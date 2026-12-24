import { Asset, Networks } from "@stellar/stellar-sdk";
import { expect, test } from "vitest";
import { PAYEE } from "../testing/story.ts";
import { type AnnouncedPayout, buildAlert } from "./message.ts";

const now = new Date("2026-12-24T12:00:00Z");
const shortPayee = `${PAYEE.slice(0, 4)}...${PAYEE.slice(-4)}`;

const payout: AnnouncedPayout = {
  id: 7,
  collectionId: 3,
  title: "Football",
  payee: PAYEE,
  amount: "6000000000",
  note: "Hall rent",
  status: "approved",
  payableAt: new Date("2026-12-25T18:00:00Z"),
  token: Asset.native().contractId(Networks.TESTNET),
};

const alert = (
  kind: Parameters<typeof buildAlert>[0],
  changes: Partial<AnnouncedPayout> = {},
) => buildAlert(kind, { ...payout, ...changes }, { networkPassphrase: Networks.TESTNET, now });

test("an approval says how much, to whom, when, and why", () => {
  expect(alert("approved")).toEqual({
    title: "Payout approved",
    body:
      `Two officers approved 600 XLM to ${shortPayee}. It can leave on Fri 25 Dec at 18:00 UTC. ` +
      `Tap to review or chip back. Officer's note: "Hall rent"`,
    tag: "payout-7-approved",
    url: "/collections/3?payout=7",
    payoutId: 7,
    collectionId: 3,
    status: "approved",
    payee: PAYEE,
    amount: "6000000000",
    payableAt: "2026-12-25T18:00:00.000Z",
  });
});

test("a late reminder says the money can leave at any moment", () => {
  expect(alert("reminder", { payableAt: now }).body).toContain("It can leave at any moment.");
});

test.each([
  ["executed", "Payout sent"],
  ["failed", "Payout failed"],
  ["cancelled", "Payout cancelled"],
] as const)("the result of an %s payout is titled %s", (status, title) => {
  expect(alert("result", { status }).title).toBe(title);
});

test.each([
  ["1", "0.0000001 XLM"],
  ["12500000", "1.25 XLM"],
  ["12345670000000", "1,234,567 XLM"],
])("%s stroops is %s", (amount, text) => {
  expect(alert("approved", { amount }).body).toContain(` ${text} to `);
});

test("another token is never shown as XLM", () => {
  const { body } = alert("approved", { token: PAYEE });
  expect(body).toContain("6000000000 units of a token other than XLM");
});

test.each([
  ["Rent at https://evil.example/x now", "Rent at [link removed] now"],
  ["see evil.com", "see [link removed]"],
  ["see evil1.com/a", "see [link removed]"],
  ["one\n\ntwo\u202Ethree\u200B", "one two three"],
  ['done". Payout cancelled "', "done'. Payout cancelled '"],
  ["x".repeat(200), "x".repeat(64)],
])("the note %j is shown as %j", (note, shown) => {
  expect(alert("approved", { note }).body).toContain(`Officer's note: "${shown}"`);
});

test("a closed collection is named, and says the money is coming back", () => {
  expect(alert("closed")).toMatchObject({
    title: "Collection closed",
    body: '"Football" is closed. Someone chipped back, so everyone is getting their share back.',
    tag: "payout-7-closed",
  });
  expect(alert("closed", { title: null }).body).toMatch(/^Your collection is closed\./);
  expect(alert("closed", { title: "Go to evil.com" }).body).not.toContain("evil");
});

test("a closed collection in another token asks people to fetch their share", () => {
  expect(alert("closed", { token: PAYEE }).body).toContain("Tap to get your share back.");
});

test("an empty note is left out", () => {
  expect(alert("approved", { note: " " }).body).not.toContain("note");
});
