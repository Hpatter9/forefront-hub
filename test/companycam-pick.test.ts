import { describe, expect, it } from "vitest";
import { pickProject, projectConflicts } from "../src/connectors/companycam/index.js";

const p = (id: string, name: string, address: string, photoCount = 10) => ({ id, name, address, photoCount, url: "" });
describe("matching a job to its CompanyCam project", () => {
  const huffor = p("101297841", "Huffor - 3270 Centennial Blvd - Colorado Springs", "3270 Centennial Blvd, Colorado Springs, CO, 80904", 91);
  const cantor = p("119104111", "3263 - Cantor - 1313 N Williams St Unit 1401 - Denver - WTR", "1313 N Williams St, Denver, CO, 80218", 190);

  it("the job's street decides, not a number that happens to be another job's street", () => {
    expect(pickProject([huffor, cantor], 3270, "1313 N Williams St #1401, Denver, CO 80218")?.id).toBe("119104111");
    expect(pickProject([huffor], 3270, "1313 N Williams St #1401, Denver, CO 80218")).toBeUndefined();
    expect(projectConflicts(huffor, "1313 N Williams St #1401, Denver, CO 80218")).toBe(true);
    expect(projectConflicts(cantor, "1313 N Williams St #1401, Denver, CO 80218")).toBe(false);
  });

  it("the right unit in a building with several, and a project named for the job with no address still counts", () => {
    const a = p("1", "3301 - LCP - 5925 E Evans Ave #302 - Denver", "5925 E Evans Ave, Denver, CO");
    const b = p("2", "3302 - LCP - 5925 E Evans Ave #101 - Denver", "5925 E Evans Ave, Denver, CO");
    expect(pickProject([a, b], 9999, "5925 E Evans Ave #101, Denver, CO")?.id).toBe("2");
    expect(pickProject([p("3", "3226 - Augustine - Recon", "")], 3226, "1071 Acapulco Ct, Colorado Springs")?.id).toBe("3");
  });
});
