import { describe, expect, it } from "vitest";
import { cylinderOf, cylinderValues, mergeRow, readBody, stamped, writeBody, type Row, type Values } from "./fields";
import { formatHlc, nextHlc, unknownTime } from "./hlc";
import { seeded, tank } from "./testing/fixtures";
import type { TankRecord } from "./types";

const record: TankRecord = { ...tank(), id: "c", revision: 1, archived: false, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" };
type Version = Parameters<typeof mergeRow>[1];
const version = (values: Values, stamp: string): Version => ({ kind: "cylinder", id: "c", fields: stamped(values, stamp) });
const merged = (versions: readonly Version[]): Row => versions.reduce<Row | undefined>((row, one) => mergeRow(row, one), undefined)!;
/** What a row holds, without the count that is this device's own. */
const held = ({ kind, id, fields, deleted }: Row) => ({ kind, id, fields: Object.fromEntries(Object.entries(fields).sort(([a], [b]) => (a < b ? -1 : 1))), deleted });

describe("merging a record", () => {
  it("ends the same in any order and with repeats, for up to three devices", () => {
    const random = seeded(7);
    for (let round = 0; round < 400; round += 1) {
      const devices = ["a", "b", "c"].slice(0, 1 + random(3));
      const versions: Version[] = [version(cylinderValues(record), unknownTime("a"))];
      const last = new Map<string, string>();
      for (let step = 0; step < 6; step += 1) {
        const device = devices[random(devices.length)];
        // Clocks that are wrong, and often the same.
        const stamp = nextHlc(last.get(device), 1_000 + random(4), device);
        last.set(device, stamp);
        const changes: Values[] = [{ name: `n${random(5)}` }, { fill: { currentPressureBar: random(200) } }, { archive: { archived: random(2) === 1 } }, { name: `m${step}`, role: `r${random(5)}` }];
        versions.push(random(12) === 0 ? { kind: "cylinder", id: "c", fields: {}, deleted: stamp } : version(changes[random(4)], stamp));
      }
      const expected = held(merged(versions));
      for (let order = 0; order < 6; order += 1) {
        const shuffled = [...versions, ...versions.filter(() => random(3) === 0)].map((one) => [random(1_000_000), one] as const).sort(([a], [b]) => a - b).map(([, one]) => one);
        expect(held(merged(shuffled))).toEqual(expected);
      }
    }
  });

  it("keeps edits of two parts, and of one part the later edit", () => {
    const base = version(cylinderValues(record), unknownTime("a"));
    const row = merged([base, version({ name: "Left" }, formatHlc(5, 0, "a")), version({ fill: { ...cylinderValues(record).fill as object, currentPressureBar: 120 } }, formatHlc(6, 0, "b")), version({ name: "Right" }, formatHlc(4, 0, "b"))]);
    expect(cylinderOf(row)).toMatchObject({ name: "Left", currentPressureBar: 120 });
  });

  it("deletes for good, also when an edit made later arrives", () => {
    const row = merged([version(cylinderValues(record), formatHlc(1, 0, "a")), { kind: "cylinder", id: "c", fields: {}, deleted: formatHlc(2, 0, "b") }, version({ name: "Later" }, formatHlc(9, 0, "a"))]);
    expect(cylinderOf(row)).toBeUndefined();
    expect(row.fields).toEqual({});
  });

  it("shows no cylinder while a part of it has not arrived", () => {
    expect(cylinderOf(merged([version({ name: "Only a name" }, formatHlc(3, 0, "a"))]))).toBeUndefined();
  });

  it("counts a revision for a change and none for a repeat", () => {
    const first = version(cylinderValues(record), formatHlc(1, 0, "a"));
    const row = merged([first, first]);
    expect(row.revision).toBe(1);
    expect(mergeRow(row, version({ name: "Next" }, formatHlc(2, 0, "a"))).revision).toBe(2);
  });
});

describe("reading a body from another device", () => {
  const now = 1_000_000;
  const fill = cylinderValues(record).fill as object;
  const read = (values: Values, ms = 5) => readBody("cylinder", writeBody(stamped(values, formatHlc(ms, 0, "a"))), now);
  it("takes what this app writes", () => {
    expect(read(JSON.parse(JSON.stringify(cylinderValues(record))) as Values)).toHaveProperty("fields");
  });
  it.each([
    ["oxygen as text", { fill: { ...fill, gas: { ...record.gas, oxygen: "0.21" } } }],
    ["fractions over one", { fill: { ...fill, gas: { ...record.gas, oxygen: 0.9, helium: 0.9 } } }],
    ["a pressure without its gas", { fill: { currentPressureBar: 5, maximumPPO2: 1.4 } }],
    ["no oxygen", { fill: { ...fill, gas: { ...record.gas, oxygen: 0, helium: 1 } } }],
    ["more pressure than the cylinder is made for", { fill: { ...fill, currentPressureBar: 240 } }],
    ["a pressure below the least to keep", { fill: { ...fill, currentPressureBar: 20 } }],
    ["a cylinder of no size", { fill: { ...fill, waterVolumeL: 0 } }],
    ["a switch deeper than the gas may be breathed", { fill: { ...fill, maximumPPO2: 1.6, gas: { ...record.gas, oxygen: 0.5, role: "deco", switchDepthM: 30 } } }],
    ["such a switch on a gas whose own role has none", { role: "deco", fill: { ...fill, maximumPPO2: 1.4, gas: { ...record.gas, oxygen: 1, helium: 0, role: "bottom", switchDepthM: 21 } } }],
    ["a field that is not known", { color: "red" }],
    ["a pressure beside whether it is archived", { archive: { archived: false, currentPressureBar: 200 } }],
    ["a gas beside when it was made", { created: { createdAt: "a", updatedAt: "a", gas: record.gas } }],
  ])("keeps aside %s", (_name, values) => {
    expect(read(values)).toBe("invalid");
  });
  it("keeps aside a newer format, a stamp too far ahead, and what is not JSON", () => {
    expect(readBody("cylinder", JSON.stringify({ v: 2, fields: {} }), now)).toBe("newer");
    expect(read({ name: "x" }, now + 86_400_001)).toBe("ahead");
    expect(read({ name: "x" }, now + 86_400_000)).toHaveProperty("fields");
    expect(readBody("cylinder", "{", now)).toBe("invalid");
  });
});
