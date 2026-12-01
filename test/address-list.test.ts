import { describe, expect, it } from "vitest";
import { addressList, buildMime } from "../src/connectors/gmail/mime.js";

describe("addresses Gmail accepts", () => {
  it("quotes names, splits fields holding two emails, and drops entries with no address", () => {
    expect(addressList(["Smith, John <john@example.com>"])).toBe('"Smith, John" <john@example.com>');
    expect(addressList(["LCP Development, LLC <ap@example.com>", "Shannon Hoag <>", "a@example.com; b@example.com"])).toBe('"LCP Development, LLC" <ap@example.com>, a@example.com, b@example.com');
    expect(addressList(["Dana <Dana Forbes <dana@example.com>>", "dana@example.com"])).toBe("dana@example.com");
    expect(addressList(["José Núñez <jose@example.com>"])).toMatch(/^=\?UTF-8\?B\?.+\?= <jose@example\.com>$/);
    expect(addressList(["Nobody"])).toBe("");
  });

  it("a hand-off with a comma in the owner's name still has a good To line", () => {
    const mime = buildMime({ from: "me@example.com", messageId: "<m@x>", to: ["Smith, John <john@example.com>"], cc: ["Shannon Hoag <>"], bcc: ["office+3200@example.com"], subject: "Project Handoff", body: "Hi John", attachments: [] } as any);
    expect(mime).toContain('To: "Smith, John" <john@example.com>');
    expect(mime).not.toMatch(/^Cc:/m);
  });
});
