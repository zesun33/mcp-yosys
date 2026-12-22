import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { ToolRunner } from "../runner.js";
import { defaultSky130Liberty } from "./synthesize.js";

export type SpiceTarget = "sky130";

export interface WriteSpiceOptions {
  netlistFile: string;
  topModule: string;
  libertyFile?: string;
  outputSpice?: string;
  cwd?: string;
}

export interface WriteSpiceResult {
  success: boolean;
  topModule: string;
  spiceFile?: string;
  nameMapFile?: string;
  validated: boolean;
  cellCount: number;
  warnings: string[];
  errors: string[];
}

// Supply pins auto-tied when the synth netlist leaves them unconnected
// (Yosys omits undriven power pins). Anything else missing is an error.
const SUPPLY_PINS = new Set(["VPWR", "VGND", "VPB", "VNB"]);

export interface ParsedInstance {
  cell: string;
  name: string;
  connections: Map<string, string>;
}

export interface ParsedModule {
  ports: string[];
  instances: ParsedInstance[];
}

type Wire = { bits: Array<number | string>; offset?: number; upto?: number };
type YosysJson = { modules: Record<string, {
  ports: Record<string, Wire>;
  netnames: Record<string, Wire>;
  cells: Record<string, {type: string; connections: Record<string, Wire["bits"]>}>;
}> };

function bitName(name: string, wire: Wire, i: number): string {
  const index = (wire.offset || 0) + (wire.upto ? wire.bits.length - i - 1 : i);
  return wire.bits.length > 1 || wire.offset !== undefined ? name + "[" + index + "]" : name;
}

/** A Yosys connection is an integer bit ID, even for escaped register
 * names. Aliases share an ID. Avoid reparsing write_verilog expressions. */
export function parseYosysBits(design: YosysJson, topModule: string): ParsedModule & {
  names: Array<{ id: number; spice: string; aliases: string[] }>;
} {
  const mod = design.modules[topModule];
  if (!mod) throw new Error("Top module not found: " + topModule);
  const ports: string[] = [];
  const names = new Map<number,string>();
  const aliases = new Map<number,string[]>();
  const reserved = new Set([...SUPPLY_PINS].map(pin => pin.toLowerCase()));
  const instances: ParsedInstance[] = [];
  for (const [base, wire] of Object.entries(mod.ports)) {
    for (let i = wire.bits.length - 1; i >= 0; i--) {
      const name = bitName(base, wire, i);
      const bit = wire.bits[i];
      if (typeof bit !== "number" || !Number.isSafeInteger(bit) || names.has(bit) || !/^[A-Za-z_][A-Za-z0-9_.\[\]]*$/.test(name) ||
          reserved.has(name.toLowerCase())) {
        throw new Error("Unsupported tied, aliased or ambiguous top port: " + name);
      }
      names.set(bit, name);
      reserved.add(name.toLowerCase());
      ports.push(name);
    }
  }
  for (const [base, wire] of Object.entries(mod.netnames)) {
    wire.bits.forEach((bit, i) => {
      if (typeof bit !== "number") return;
      if (!aliases.has(bit)) aliases.set(bit, []);
      aliases.get(bit)!.push(bitName(base, wire, i));
    });
  }
  for (const [instance, cell] of Object.entries(mod.cells)) {
    const connections = new Map<string,string>();
    for (const [pin, bits] of Object.entries(cell.connections)) {
      const bit = bits[0];
      if (bits.length !== 1 || typeof bit !== "number" || !Number.isSafeInteger(bit)) {
        throw new Error("Expected one connected scalar bit (use tie cells) at " + instance + "." + pin);
      }
      if (!names.has(bit)) {
        let name = "yosys_n" + bit;
        while (reserved.has(name.toLowerCase())) name = "_" + name;
        names.set(bit, name);
        reserved.add(name.toLowerCase());
      }
      connections.set(pin, names.get(bit)!);
    }
    instances.push({cell:cell.type, name:"inst" + instances.length, connections});
  }
  return { ports, instances, names: Array.from(names, ([id, spice]) => ({ id, spice, aliases: aliases.get(id) ?? [] })) };
}

/** Parses `.subckt CELL ports...` (with `+` continuations) from a SPICE file. */
export function parseSpiceSubcktPorts(text: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const seen = new Set<string>();
  const logical = text.replace(/\r?\n[ \t]*\+/g, " ");
  const re = /^[ \t]*\.subckt[ \t]+(\S+)[ \t]*([^\n*]*)/gim;
  let m: RegExpExecArray | null;
  while ((m = re.exec(logical)) !== null) {
    const key = m[1].toLowerCase();
    if (seen.has(key)) throw new Error("Duplicate PDK subcircuit: " + m[1]);
    seen.add(key);
    out.set(m[1], m[2].trim().split(/\s+/).filter(Boolean));
  }
  return out;
}

export function buildSchematicSpice(
  topModule: string,
  parsed: ParsedModule,
  cellPorts: Map<string, string[]>,
  includePath: string
): { text: string; cellCount: number } {
  const lines: string[] = [
    `* Hierarchical SPICE schematic generated from synthesis netlist for LVS.`,
    `* Cell port order follows the PDK models; unconnected supply pins tie to global supplies.`,
    `.include "${includePath}"`,
    `.subckt ${topModule} ${parsed.ports.join(" ")}`,
  ];
  let n = 0;
  for (const inst of parsed.instances) {
    const order = cellPorts.get(inst.cell);
    if (!order) {
      throw new Error(`Cell '${inst.cell}' (instance ${inst.name}) has no model in the PDK SPICE file.`);
    }
    if (!order.length || new Set(order.map(pin => pin.toLowerCase())).size !== order.length ||
        [...inst.connections.keys()].some(pin => !order.includes(pin))) {
      throw new Error("Inconsistent cell port list for " + inst.cell);
    }
    const nets: string[] = [];
    for (const port of order) {
      const net = inst.connections.get(port);
      if (net !== undefined && net !== "") {
        if (/^[01]'[bhd]/i.test(net) || /^(1'b[01]|1'h[0-9a-f])$/i.test(net)) {
          throw new Error(`Instance ${inst.name} ties port ${port} to constant '${net}'; tie cells are not supported.`);
        }
        if (/\s/.test(net)) throw new Error("Invalid SPICE node: " + net);
        nets.push(net);
      } else if (SUPPLY_PINS.has(port.toUpperCase())) {
        nets.push(port.toUpperCase());
      } else {
        throw new Error(`Instance ${inst.name} leaves signal port ${port} unconnected; cannot emit SPICE.`);
      }
    }
    lines.push(`X${inst.name} ${nets.join(" ")} ${inst.cell}`);
    n++;
  }
  lines.push(".ends");
  return { text: lines.join("\n") + "\n", cellCount: n };
}

function pdkSpiceFromLiberty(libertyPath: string): string | undefined {
  // .../sky130A/libs.ref/sky130_fd_sc_hd/lib/<corner>.lib ->
  // .../sky130A/libs.ref/sky130_fd_sc_hd/spice/sky130_fd_sc_hd.spice
  const m = libertyPath.replace(/\\/g, "/").match(/^(.*libs\.ref\/sky130_fd_sc_hd)\/lib\/[^/]+\.lib$/);
  return m ? `${m[1]}/spice/sky130_fd_sc_hd.spice` : undefined;
}

export async function runYosysWriteSpice(
  runner: ToolRunner,
  options: WriteSpiceOptions
): Promise<WriteSpiceResult> {
  const fail = (errors: string[]): WriteSpiceResult => ({
    success: false, validated: false, topModule: options.topModule, cellCount: 0, warnings: [], errors,
  });
  if (!options.netlistFile) return fail(["No netlist file specified."]);

  // PDK cell models are required for hierarchical LVS expansion; only the
  // Sky130 PDK ships SPICE models today.
  const liberty = options.libertyFile || defaultSky130Liberty(runner);
  if (!liberty) {
    return fail(["SPICE schematic export needs the Sky130 PDK cell models: set MCP_YOSYS_PDK_ROOT to a volare sky130 cache (the <sha> version dir)."]);
  }
  const modelLib = pdkSpiceFromLiberty(liberty);
  if (!modelLib) {
    return fail([`SPICE schematic export needs Sky130 PDK cell models; liberty '${liberty}' is not a sky130_fd_sc_hd library.`]);
  }
  // The .include path must resolve where Netgen runs. Default PDK flow:
  // container path /pdk/... (Netgen runs containerized with /pdk mounted);
  // host runtime uses the host path. Explicit relative liberty files pass
  // through untouched (resolved against the tool cwd, same as liberty).
  const pdkDir = runner.getPdkDir();
  const toHostPath = (p: string) =>
    p.startsWith("/pdk/") && pdkDir ? path.join(pdkDir, p.slice("/pdk/".length)) : p;
  const includePath = runner.getRuntime() === "host" ? toHostPath(modelLib) : modelLib;
  // Parsing always reads through the host filesystem.
  const hostModels = path.resolve(options.cwd || process.cwd(), toHostPath(modelLib));

  const base = path.resolve(options.cwd || process.cwd());
  const out = options.outputSpice || `${options.topModule}_schematic.spice`;
  const jsonFile = ".yosys-" + randomUUID() + ".json";
  const nameMapFile = out + ".map.json";
  try {
    // Re-read the exact caller-supplied Verilog. A sibling JSON file could
    // belong to a different design, or predate an intentional mutation.
    if (!/^[a-zA-Z_][a-zA-Z0-9_$]*$/.test(options.topModule) || /["\n\r]/.test(options.netlistFile)) {
      return fail(["Unsupported module name or netlist path."]);
    }
    for (const file of [out, nameMapFile]) {
      if (await fs.lstat(path.resolve(base, file)).catch(() => undefined)) return fail(["Output already exists: " + file]);
    }
    const lib = await fs.stat(path.resolve(base, toHostPath(liberty))).catch(() => undefined);
    if (!lib?.isFile() || !lib.size) return fail(["Cannot read Liberty file: " + liberty]);
    const input = path.relative(base, path.resolve(base, options.netlistFile));
    const result = await runner.execute("yosys", ["-q", "-p",
      'read_verilog -sv "' + input + '"; write_json ' + jsonFile], {cwd:base, timeoutMs:60000});
    if (result.timedOut || result.exitCode !== 0 || /implicit(?:ly)? declared|out of bounds/i.test(result.stderr)) {
      return fail(["Yosys could not elaborate the supplied mapped netlist.", result.stderr.slice(-500)]);
    }
    const models = await fs.readFile(hostModels, "utf-8").catch(() => "");
    if (!models) {
      return fail([`Could not read PDK SPICE models at '${hostModels}'; is MCP_YOSYS_PDK_ROOT set to the volare <sha> version dir?`]);
    }
    const parsed = parseYosysBits(JSON.parse(await fs.readFile(path.join(base, jsonFile), "utf8")), options.topModule);
    if (parsed.instances.length === 0) {
      return fail([`No cell instances found for top '${options.topModule}'; expected Yosys write_verilog output.`]);
    }
    const cellPorts = parseSpiceSubcktPorts(models);
    const { text, cellCount } = buildSchematicSpice(options.topModule, parsed, cellPorts, includePath);
    await fs.writeFile(path.resolve(base, out), text, {flag:"wx"});
    const readback = await fs.readFile(path.resolve(base, out), "utf8");
    if (readback !== text) throw new Error("SPICE readback differs from generated schematic.");
    const rows = readback.split(/\r?\n/).filter(row => row.startsWith("X"));
    if (rows.length !== parsed.instances.length) throw new Error("SPICE cell count mismatch.");
    rows.forEach((row, i) => {
      const inst = parsed.instances[i];
      const fields = row.split(/\s+/);
      const pins = cellPorts.get(inst.cell)!;
      if (fields.length !== pins.length + 2 || fields.at(-1) !== inst.cell || fields[0] !== "X" + inst.name ||
          pins.some((pin,j) => fields[j+1] !== (inst.connections.get(pin) ?? pin))) {
        throw new Error("SPICE pin count or connectivity mismatch at " + inst.name);
      }
    });
    await fs.writeFile(path.resolve(base, nameMapFile), JSON.stringify(parsed.names, null, 2) + "\n", {flag:"wx"});
    return { success: true, validated:true, topModule: options.topModule, spiceFile: out, nameMapFile, cellCount, warnings: [], errors: [] };
  } catch (e) {
    return fail([e instanceof Error ? e.message : String(e)]);
  } finally {
    await fs.rm(path.join(base, jsonFile), {force:true});
  }
}
