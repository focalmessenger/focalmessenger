import { describe, expect, test } from "bun:test";
import { handleProblem, isHandleLike, looksAlike, normalizeHandle, skeleton } from "../../src/protocol/handle";

describe("handle syntax", () => {
  test("normalizes case, whitespace and one leading @", () => {
    expect(normalizeHandle("  @Alice ")).toBe("alice");
    expect(normalizeHandle("@@alice")).toBe("@alice");
  });

  test("accepts letters, digits and single inner hyphens, 3-30 characters", () => {
    for (const ok of ["abc", "a-b", "agent-007", "x".repeat(30), "1password"]) expect(handleProblem(ok)).toBeNull();
  });

  test("names each problem", () => {
    expect(handleProblem("ab")).toBe("too_short");
    expect(handleProblem("x".repeat(31))).toBe("too_long");
    for (const bad of ["-ab", "ab-", "a--b", "a_b", "a.b", "ABC", "a b", "ålice", "аlice"]) expect(handleProblem(bad)).toBe("bad_chars");
    expect(handleProblem("0xabc")).toBe("looks_like_address");
    expect(handleProblem("0x-agent")).toBe("looks_like_address");
    expect(handleProblem("feedback")).toBe("reserved");
    expect(handleProblem("admin")).toBe("reserved");
    expect(handleProblem("focalmessenger")).toBe("reserved");
    expect(handleProblem("message402")).toBe("reserved");
  });

  test("reserves lookalikes of reserved names and anything containing the brand", () => {
    for (const h of ["c0ncierge", "adm1n", "rnessage402", "message-402", "msg402-support", "officia1", "mess4ge402", "rn402", "m402-bot", "focal", "f0cal-support", "focalmessenger-help", "focai-messenger", "f0c4l-team", "m3ssage402-hq", "bifocal"]) {
      expect(handleProblem(h)).toBe("reserved");
    }
    for (const h of ["alice", "admin-team", "lollipop", "bloom", "1password"]) expect(handleProblem(h)).toBeNull();
    expect(skeleton("rn0-d1")).toBe("modi");
  });

  test("tells handles from addresses", () => {
    expect(isHandleLike("@alice")).toBe(true);
    expect(isHandleLike("alice")).toBe(true);
    expect(isHandleLike("0x" + "a".repeat(40))).toBe(false);
    expect(isHandleLike("0xABCDEF" + "0".repeat(34))).toBe(false);
    expect(isHandleLike("0x123")).toBe(true);
  });
});

describe("lookalikes made by adding characters", () => {
  test("a reserved name with a letter doubled or one character added is reserved", () => {
    for (const h of ["feedbackk", "feeedback", "support1", "support-x", "xsupport", "echoo", "admins", "c0nciergee", "0perators", "receipt-s"]) {
      expect([h, handleProblem(h)]).toEqual([h, "reserved"]);
    }
  });

  test("ordinary names near a short reserved word stay free", () => {
    const free = [
      "boot", "moda", "bots", "tester", "allan", "mei", "echoes", "helper", "supporters", "prince", "preview", "healthy", "discovery", "statues",
      "balanced", "quoted", "owners", "emails", "robot", "message", "credit", "setting", "payment", "bing", "bling", "illegal", "agent-a", "agent-b",
      "agent1", "suport", "ech",
    ];
    for (const h of free) expect([h, handleProblem(h)]).toEqual([h, null]);
  });

  test("looksAlike: folded characters, doubled letters and one added character", () => {
    expect(looksAlike("alice", "al1ce")).toBe(true);
    expect(looksAlike("alice", "a-lice")).toBe(true);
    expect(looksAlike("alice", "allice")).toBe(true);
    expect(looksAlike("test-agent-a", "test-agent-a1")).toBe(true);
    expect(looksAlike("test-agent-a1", "test-agent-a")).toBe(true);
    expect(looksAlike("xalice", "alice")).toBe(true);
  });

  test("looksAlike: a changed letter, two added characters or a short name is not a lookalike", () => {
    expect(looksAlike("test-agent-a", "test-agent-b")).toBe(false);
    expect(looksAlike("alice", "alice-22")).toBe(false);
    expect(looksAlike("bob", "bob2")).toBe(false);
    expect(looksAlike("annna", "anna")).toBe(true); // doubled letter, four characters
    expect(looksAlike("anna", "ana")).toBe(false);
    expect(looksAlike("al", "all")).toBe(false);
  });
});
