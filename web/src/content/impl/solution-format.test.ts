import { describe, expect, expectTypeOf, it } from "vitest";
import {
  parseSolutionFile,
  serializeSolutionFile,
  type ParsedSolutionFile,
} from "@content/api/solutionFileFormat";

describe("solutionFileFormat", () => {
  it("writes large recordings without passing every byte as a function argument", () => {
    const solutionData = new Uint8Array(256 * 1024);
    solutionData.set([1, 0, 65, 66, 67, 68]);
    solutionData[solutionData.length - 1] = 0x42;
    const bytes = serializeSolutionFile({
      ruleset: "MS",
      flags: 0,
      extraHeader: new Uint8Array(),
      setName: null,
      entries: [{ levelNumber: 1, password: "ABCD", bestTimeTicks: 0, solutionData, expandedSolution: null }],
    });
    expect(new DataView(bytes.buffer).getUint32(8, true)).toBe(solutionData.length);
    expect(bytes.subarray(12).every((value, i) => value === solutionData[i])).toBe(true);
  });

  it("keeps classic solution files limited to MS and Lynx", () => {
    expectTypeOf<ParsedSolutionFile["ruleset"]>().toEqualTypeOf<"MS" | "Lynx">();
  });

  it("round-trips the optional set name header entry", () => {
    const bytes = serializeSolutionFile({
      ruleset: "Lynx",
      flags: 3,
      extraHeader: Uint8Array.from([0xaa, 0xbb]),
      setName: "CCLP5",
      entries: [
        {
          levelNumber: 1,
          password: "ABCD",
          bestTimeTicks: null,
          solutionData: null,
          expandedSolution: null,
        },
      ],
    });

    expect(parseSolutionFile(bytes)).toEqual({
      ruleset: "Lynx",
      flags: 3,
      extraHeader: Uint8Array.from([0xaa, 0xbb]),
      setName: "CCLP5",
      entries: [
        {
          levelNumber: 1,
          password: "ABCD",
          bestTimeTicks: null,
          solutionData: null,
          expandedSolution: null,
        },
      ],
    });
  });
});
