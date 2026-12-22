import test from "node:test";
import assert from "node:assert/strict";
import {
  parseYosysBits,
  parseSpiceSubcktPorts,
  buildSchematicSpice,
} from "../src/tools/spice.js";

const NETLIST = {modules: {counter:{
  ports:{clk:{bits:[2]},count:{bits:[6,7,8,9]},en:{bits:[3]},rst_n:{bits:[4]}},
  netnames:{"mem[16]":{bits:[12,13]}, "mem[8]":{bits:[14,15]}},
  cells:{
    nand:{type:"sky130_fd_sc_hd__nand2_1",connections:{A:[6],B:[3],Y:[12]}},
    ff:{type:"sky130_fd_sc_hd__dfrtp_1",connections:{CLK:[2],D:[14],Q:[6],RESET_B:[4]}}
  }
}}};

test("parseYosysBits extracts ports with bus expansion and instances", () => {
  const parsed = parseYosysBits(NETLIST, "counter");
  assert.deepEqual(parsed.ports, ["clk", "count[3]", "count[2]", "count[1]", "count[0]", "en", "rst_n"]);
  assert.equal(parsed.instances.length, 2);
  assert.equal(parsed.instances[0].cell, "sky130_fd_sc_hd__nand2_1");
  assert.equal(parsed.instances[0].connections.get("A"), "count[0]");
  assert.equal(parsed.instances[1].connections.get("RESET_B"), "rst_n");
});

test("parseYosysBits throws on missing top", () => {
  assert.throws(() => parseYosysBits(NETLIST, "nope"), /not found/);
});

test("parseSpiceSubcktPorts handles continuations", () => {
  const text = `.subckt sky130_fd_sc_hd__nand2_1 A B VGND VNB VPB VPWR Y
X0 Y A VPWR VPB sky130_fd_pr__pfet_01v8_hvt
.ends
.subckt sky130_fd_sc_hd__dfrtp_1 CLK D RESET_B VGND
+ VNB VPB VPWR Q
.ends
`;
  const ports = parseSpiceSubcktPorts(text);
  assert.deepEqual(ports.get("sky130_fd_sc_hd__nand2_1"), ["A", "B", "VGND", "VNB", "VPB", "VPWR", "Y"]);
  assert.deepEqual(ports.get("sky130_fd_sc_hd__dfrtp_1"), ["CLK", "D", "RESET_B", "VGND", "VNB", "VPB", "VPWR", "Q"]);
});

test("buildSchematicSpice ties supplies and orders ports per PDK", () => {
  const parsed = parseYosysBits(NETLIST, "counter");
  const cellPorts = parseSpiceSubcktPorts(`.subckt sky130_fd_sc_hd__nand2_1 A B VGND VNB VPB VPWR Y
.ends
.subckt sky130_fd_sc_hd__dfrtp_1 CLK D Q RESET_B VGND VNB VPB VPWR
.ends
`);
  const { text, cellCount } = buildSchematicSpice("counter", parsed, cellPorts, "/pdk/models.spice");
  assert.equal(cellCount, 2);
  assert.ok(text.includes('.include "/pdk/models.spice"'));
  assert.ok(text.includes(".subckt counter clk count[3] count[2] count[1] count[0] en rst_n"));
  assert.ok(text.includes("Xinst0 count[0] en VGND VNB VPB VPWR yosys_n12 sky130_fd_sc_hd__nand2_1"));
  assert.ok(text.includes("Xinst1 clk yosys_n14 count[0] rst_n VGND VNB VPB VPWR sky130_fd_sc_hd__dfrtp_1"));
  assert.ok(text.trimEnd().endsWith(".ends"));
});

test("buildSchematicSpice errors on unknown cells and floating signals", () => {
  const parsed = parseYosysBits(NETLIST, "counter");
  assert.throws(
    () => buildSchematicSpice("counter", parsed, new Map(), "/pdk/x.spice"),
    /has no model/
  );
  const badPorts = new Map([
    ["sky130_fd_sc_hd__nand2_1", ["A", "B", "EXTRA", "Y"]],
    ["sky130_fd_sc_hd__dfrtp_1", ["CLK", "D", "Q", "RESET_B"]],
  ]);
  assert.throws(
    () => buildSchematicSpice("counter", parsed, badPorts, "/pdk/x.spice"),
    /unconnected/
  );
});

test("register bits retain their identity and column selects through aliases", () => {
  const mod = parseYosysBits(NETLIST, "counter");
  const left = mod.names.find(n => n.id === 12)!;
  const right = mod.names.find(n => n.id === 14)!;
  assert.deepEqual(left.aliases, ["mem[16][0]"]);
  assert.notEqual(left.spice, right.spice);
  const broken = structuredClone(NETLIST);
  broken.modules.counter.cells.nand.connections.A = [6,7];
  assert.throws(() => parseYosysBits(broken, "counter"), /scalar/);
});

test("rejects duplicate cell models, extra signal pins and ambiguous names", () => {
  assert.throws(() => parseSpiceSubcktPorts(".subckt inv A Y\n.ends\n.subckt INV Y A\n.ends\n"), /Duplicate/);
  const parsed = parseYosysBits(NETLIST, "counter");
  const missing = new Map([["sky130_fd_sc_hd__nand2_1", ["A","Y"]]]);
  assert.throws(() => buildSchematicSpice("counter", parsed, missing, "lib"), /Inconsistent/);
  const aliased = structuredClone(NETLIST);
  aliased.modules.counter.ports.rst_n.bits = [3];
  assert.throws(() => parseYosysBits(aliased, "counter"), /aliased/);
});
