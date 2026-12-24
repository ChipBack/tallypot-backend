import { Asset } from "@stellar/stellar-sdk";
import type { AlertKind } from "./plan.ts";

export interface AnnouncedPayout {
  id: number;
  collectionId: number;
  /** Written by an officer. Missing for the same reason as `token`. */
  title: string | null;
  payee: string;
  amount: string;
  note: string;
  status: "approved" | "executed" | "failed" | "cancelled";
  payableAt: Date;
  /** Missing if the group was created before the events we could read. */
  token: string | null;
}

/** What a phone receives. The README describes it for the web app. */
export interface AlertPayload {
  title: string;
  body: string;
  /** The same for every copy of one alert, so a phone shows it once. */
  tag: string;
  url: string;
  payoutId: number;
  collectionId: number;
  status: AnnouncedPayout["status"];
  payee: string;
  amount: string;
  payableAt: string;
}

const MAX_TEXT = 64;
const XLM_DECIMALS = 7;

const dateFormat = new Intl.DateTimeFormat("en-GB", {
  weekday: "short",
  day: "numeric",
  month: "short",
  timeZone: "UTC",
});
const timeFormat = new Intl.DateTimeFormat("en-GB", {
  hour: "2-digit",
  minute: "2-digit",
  timeZone: "UTC",
});

export function buildAlert(
  kind: AlertKind,
  payout: AnnouncedPayout,
  { networkPassphrase, now }: { networkPassphrase: string; now: Date },
): AlertPayload {
  const isXlm = payout.token === Asset.native().contractId(networkPassphrase);
  const amount = isXlm
    ? `${formatXlm(payout.amount)} XLM`
    : `${payout.amount} units of a token other than XLM`;
  const payee = `${payout.payee.slice(0, 4)}...${payout.payee.slice(-4)}`;

  return {
    ...(kind === "closed"
      ? describeClosing(payout, isXlm)
      : describe(kind, payout, amount, payee, now)),
    tag: `payout-${payout.id}-${kind}`,
    url: `/collections/${payout.collectionId}?payout=${payout.id}`,
    payoutId: payout.id,
    collectionId: payout.collectionId,
    status: payout.status,
    payee: payout.payee,
    amount: payout.amount,
    payableAt: payout.payableAt.toISOString(),
  };
}

/** We only send refunds in XLM. Members get other tokens back in the app. */
function describeClosing(
  { title }: AnnouncedPayout,
  isXlm: boolean,
): Pick<AlertPayload, "title" | "body"> {
  const name = cleanText(title ?? "");
  const refunds = isXlm
    ? "so everyone is getting their share back."
    : "so the payout will not be sent. Tap to get your share back.";
  return {
    title: "Collection closed",
    body: `${name ? `"${name}"` : "Your collection"} is closed. Someone chipped back, ${refunds}`,
  };
}

function describe(
  kind: Exclude<AlertKind, "closed">,
  { status, note, payableAt }: AnnouncedPayout,
  amount: string,
  payee: string,
  now: Date,
): Pick<AlertPayload, "title" | "body"> {
  // The officer's words go last and are labelled, so they cannot pass for ours.
  const quoted = cleanText(note);
  const ending = quoted ? ` Officer's note: "${quoted}"` : "";
  const leaves =
    payableAt > now
      ? `It can leave on ${dateFormat.format(payableAt)} at ${timeFormat.format(payableAt)} UTC.`
      : "It can leave at any moment.";

  switch (kind) {
    case "approved":
      return {
        title: "Payout approved",
        body: `Two officers approved ${amount} to ${payee}. ${leaves} Tap to review or chip back.${ending}`,
      };
    case "reminder":
      return {
        title: "Last chance to chip back",
        body: `${amount} is going to ${payee}. ${leaves} Tap to review or chip back.${ending}`,
      };
    case "result":
      if (status === "executed") {
        return {
          title: "Payout sent",
          body: `${amount} went to ${payee}.${ending}`,
        };
      }
      return {
        title: status === "failed" ? "Payout failed" : "Payout cancelled",
        body: `${amount} to ${payee} was not sent. The money is still in the collection.${ending}`,
      };
  }
}

/** Officers write notes and titles, so they must not add links, lines or hidden text. */
function cleanText(value: string): string {
  const text = value
    .replace(/[\p{C}\p{Z}\s]+/gu, " ")
    .replace(/\S*(?:\/\/|[\p{L}\p{N}]\.\p{L}{2,})\S*/gu, "[link removed]")
    .replace(/["“”]/g, "'")
    .trim();
  return [...text].slice(0, MAX_TEXT).join("");
}

function formatXlm(stroops: string): string {
  const digits = stroops.padStart(XLM_DECIMALS + 1, "0");
  const whole = BigInt(digits.slice(0, -XLM_DECIMALS)).toLocaleString("en-US");
  const fraction = digits.slice(-XLM_DECIMALS).replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : whole;
}
