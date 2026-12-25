import { describe, expect, it } from "vitest";
import { HimalayaSource, type HimalayaExec } from "../src/source.js";

const MIME = [
  "Message-ID: <real-id-1@example.test>",
  "From: Ann <ann@example.test>",
  "To: Bob <bob@example.test>",
  "Subject: Contract renewal",
  "Date: Sun, 29 Nov 2026 19:29:10 +0900",
  "MIME-Version: 1.0",
  "Content-Type: text/plain; charset=utf-8",
  "",
  "The renewal terms are unchanged.",
  "",
].join("\r\n");

const V2_ENVELOPE = {
  id: "7",
  "message-id": "real-id-1@example.test",
  "in-reply-to": ["parent@example.test"],
  subject: "Contract renewal",
  from: { name: "Ann", addr: "ann@example.test" },
  to: [{ name: "Bob", addr: "bob@example.test" }],
  date: "2026-11-29T19:29:10+09:00",
};

const V3_ENVELOPE = {
  id: "7",
  messageId: "real-id-1@example.test",
  inReplyTo: ["parent@example.test"],
  flags: [],
  subject: "Contract renewal",
  from: [{ name: "Ann", email: "ann@example.test" }],
  to: [{ name: "Bob", email: "bob@example.test" }],
  date: "2026-11-29T19:29:10+09:00",
};

function exec(envelope: object, readStdout: string): HimalayaExec {
  return async (args) => {
    if (args.includes("envelope")) return { stdout: JSON.stringify({ envelopes: [envelope], nextPage: null, errors: [] }) };
    if (args.includes("read")) return { stdout: readStdout };
    throw new Error(`unexpected himalaya call: ${args.join(" ")}`);
  };
}

async function readOne(envelope: object, readStdout: string) {
  const source = new HimalayaSource("acct", "INBOX", undefined, 10, undefined, { exec: exec(envelope, readStdout), retryAttempts: 1 });
  const [message] = await source.list();
  return message;
}

describe("Himalaya 3 message shape", () => {
  it("reads the raw message from the base64 `data` field", async () => {
    const message = await readOne(V3_ENVELOPE, JSON.stringify({ data: Buffer.from(MIME).toString("base64") }));
    expect(message.rawMime).toBe(MIME);
    expect(message.rawMime).toContain("The renewal terms are unchanged.");
  });

  it("keeps non-ASCII bodies intact through the base64 round trip", async () => {
    const korean = MIME.replace("The renewal terms are unchanged.", "갱신 조건은 그대로입니다.");
    const message = await readOne(V3_ENVELOPE, JSON.stringify({ data: Buffer.from(korean, "utf8").toString("base64") }));
    expect(message.rawMime).toContain("갱신 조건은 그대로입니다.");
  });

  it("reads the Message-ID and In-Reply-To from the camelCase envelope fields, so threading still works", async () => {
    const message = await readOne(V3_ENVELOPE, JSON.stringify({ data: Buffer.from(MIME).toString("base64") }));
    expect(message.messageId).toBe("real-id-1@example.test");
    expect(message.inReplyTo).toBe("parent@example.test");
  });

  it("still reads the Himalaya 2 shape: `message` and hyphenated envelope keys", async () => {
    const message = await readOne(V2_ENVELOPE, JSON.stringify({ message: MIME }));
    expect(message.rawMime).toBe(MIME);
    expect(message.messageId).toBe("real-id-1@example.test");
    expect(message.inReplyTo).toBe("parent@example.test");
  });

  it("reads Himalaya 3 object flags without stringifying them to [object Object]", async () => {
    const withFlags = { ...V3_ENVELOPE, flags: [{ raw: "\\Seen", iana: "seen" }, { raw: "\\Flagged", iana: "flagged" }] };
    const message = await readOne(withFlags, JSON.stringify({ data: Buffer.from(MIME).toString("base64") }));
    expect(message.flags).toEqual(["seen", "flagged"]);
  });

  it("reads sender and recipient addresses from both v3 email and v2 addr shapes", async () => {
    const v3 = await readOne(V3_ENVELOPE, JSON.stringify({ data: Buffer.from(MIME).toString("base64") }));
    expect(v3.from).toBe("ann@example.test");
    expect(v3.to).toEqual(["bob@example.test"]);
    const v2 = await readOne(V2_ENVELOPE, JSON.stringify({ message: MIME }));
    expect(v2.from).toBe("ann@example.test");
    expect(v2.to).toEqual(["bob@example.test"]);
  });

  it("does not mistake a JSON reply with neither field for a message: it fails loudly instead of indexing JSON as mail", async () => {
    const source = new HimalayaSource("acct", "INBOX", undefined, 10, undefined, {
      exec: exec(V3_ENVELOPE, JSON.stringify({ unexpected: true })),
      retryAttempts: 1,
    });
    const result = await source.collect();
    expect(result.messages).toHaveLength(0);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0].error).toMatch(/message read|raw message/i);
  });
});
