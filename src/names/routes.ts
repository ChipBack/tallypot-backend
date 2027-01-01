import { randomBytes } from "node:crypto";
import type { FastifyInstance, FastifyReply } from "fastify";
import { HttpError } from "../api/errors.ts";
import {
  addressSchema,
  checkAddress,
  idParams,
  limitRequests,
} from "../api/requests.ts";
import type { Database } from "../database/database.ts";
import { RateLimiter } from "../rate-limit.ts";
import type { RelayNetwork } from "../relay/network.ts";
import type { PolicyOptions } from "../relay/policy.ts";
import { cleanName } from "./name.ts";
import { type Proof, readSigner } from "./proof.ts";

/** Each one asks the network to check a signature. */
const PROOFS_PER_IP = 30;
/** High, because a whole group on the same Wi-Fi shares one address. */
const JOINS_PER_IP = 200;
/** Stops someone with the code from filling the database. */
const MAX_NAMES = 1_000;
const MAX_BODY_BYTES = 16 * 1024;

const codeSchema = { type: "string", minLength: 1, maxLength: 64 };

const proofSchema = {
  type: "object",
  required: ["func", "auth"],
  properties: {
    func: { type: "string", minLength: 1 },
    auth: { type: "array", maxItems: 1, items: { type: "string", minLength: 1 } },
  },
};

const removeSchema = {
  ...proofSchema,
  required: [...proofSchema.required, "address"],
  properties: { ...proofSchema.properties, address: addressSchema },
};

const joinSchema = {
  type: "object",
  required: ["code", "address", "name"],
  properties: {
    code: codeSchema,
    address: addressSchema,
    name: { type: "string", maxLength: 200 },
  },
};

// A header, because addresses of pages end up in logs.
const codeHeader = {
  type: "object",
  required: ["x-invite-code"],
  properties: { "x-invite-code": codeSchema },
};

export interface NameOptions {
  database: Database;
  network: RelayNetwork;
  policy: PolicyOptions;
}

interface ProofRequest {
  ip: string;
  params: { id: number };
  body: Proof;
}

export function nameRoutes(
  app: FastifyInstance,
  { database, network, policy }: NameOptions,
  done: () => void,
) {
  const proofsPerIp = new RateLimiter(PROOFS_PER_IP);
  const joinsPerIp = new RateLimiter(JOINS_PER_IP);

  /** Returns what the signer is in the group. Someone outside it has no roles. */
  async function readRoles(
    { ip, params, body }: ProofRequest,
    reply: FastifyReply,
  ): Promise<string[]> {
    limitRequests(proofsPerIp, ip, reply);
    const signer = await readSigner(body, network, policy);
    const rows = await database.query<{ role: string }>(
      "SELECT role FROM group_roles WHERE group_id = $1 AND address = $2",
      [params.id, signer],
    );
    return rows.map(({ role }) => role);
  }

  async function requireOfficer(request: ProofRequest, reply: FastifyReply): Promise<void> {
    const roles = await readRoles(request, reply);
    if (!roles.includes("officer")) {
      throw new HttpError(403, "NOT_OFFICER", "Only this group's officers can do this");
    }
  }

  async function requireInGroup(request: ProofRequest, reply: FastifyReply): Promise<void> {
    const roles = await readRoles(request, reply);
    if (roles.length === 0) {
      throw new HttpError(403, "NOT_IN_GROUP", "Only people in this group can do this");
    }
  }

  app.post<{ Params: { id: number }; Body: Proof }>(
    "/groups/:id/invite",
    { schema: { params: idParams, body: proofSchema }, bodyLimit: MAX_BODY_BYTES },
    async (request, reply) => {
      await requireInGroup(request, reply);
      return { code: await getInviteCode(database, request.params.id) };
    },
  );

  app.post<{ Params: { id: number }; Body: Proof }>(
    "/groups/:id/invite/replace",
    { schema: { params: idParams, body: proofSchema }, bodyLimit: MAX_BODY_BYTES },
    async (request, reply) => {
      await requireOfficer(request, reply);
      return { code: await replaceInviteCode(database, request.params.id) };
    },
  );

  app.post<{ Params: { id: number }; Body: Proof & { address: string } }>(
    "/groups/:id/names/remove",
    { schema: { params: idParams, body: removeSchema }, bodyLimit: MAX_BODY_BYTES },
    async (request, reply) => {
      const { id } = request.params;
      const { address } = request.body;
      checkAddress(address);
      await requireOfficer(request, reply);
      await database.query("DELETE FROM names WHERE group_id = $1 AND address = $2", [
        id,
        address,
      ]);
      return reply.code(204).send();
    },
  );

  app.post<{ Params: { id: number }; Body: { code: string; address: string; name: string } }>(
    "/groups/:id/join",
    { schema: { params: idParams, body: joinSchema }, bodyLimit: MAX_BODY_BYTES },
    async (request, reply) => {
      limitRequests(joinsPerIp, request.ip, reply);
      const { id } = request.params;
      const { code, address } = request.body;
      checkAddress(address);
      const name = cleanName(request.body.name);
      if (!name) {
        throw new HttpError(400, "BAD_NAME", "Enter a name of up to 40 characters");
      }
      await checkCode(database, id, code);
      return { address, name: await saveName(database, id, address, name) };
    },
  );

  app.get<{ Params: { id: number }; Headers: { "x-invite-code": string } }>(
    "/groups/:id/names",
    { schema: { params: idParams, headers: codeHeader } },
    async ({ params: { id }, headers }) => {
      await checkCode(database, id, headers["x-invite-code"]);
      return database.query(
        "SELECT address, name FROM names WHERE group_id = $1 ORDER BY name, address",
        [id],
      );
    },
  );

  done();
}

/** Makes the code the first time. After that, everyone in the group gets the same one. */
async function getInviteCode(database: Database, id: number): Promise<string> {
  const [invite] = await database.query<{ code: string }>(
    `INSERT INTO invites (group_id, code) VALUES ($1, $2)
     ON CONFLICT (group_id) DO UPDATE SET code = invites.code
     RETURNING code`,
    [id, newCode()],
  );
  if (!invite) throw new Error("The invite code was not saved");
  return invite.code;
}

/** Every link with the old code stops working. The names stay. */
async function replaceInviteCode(database: Database, id: number): Promise<string> {
  const code = newCode();
  await database.query(
    `INSERT INTO invites (group_id, code) VALUES ($1, $2)
     ON CONFLICT (group_id) DO UPDATE SET code = excluded.code`,
    [id, code],
  );
  return code;
}

const newCode = () => randomBytes(16).toString("base64url");

/** A wrong code and a group without one look the same to the caller. */
async function checkCode(database: Database, id: number, code: string): Promise<void> {
  const found = await database.query(
    "SELECT 1 FROM invites WHERE group_id = $1 AND code = $2",
    [id, code],
  );
  if (found.length === 0) {
    throw new HttpError(403, "BAD_CODE", "This invite link does not work");
  }
}

/** Returns the name that is kept, which is the first one saved for the address. */
async function saveName(
  database: Database,
  id: number,
  address: string,
  name: string,
): Promise<string> {
  return database.transaction(async (tx) => {
    // Holding the group's row makes the count right when many join at once.
    await tx.query("SELECT 1 FROM invites WHERE group_id = $1 FOR UPDATE", [id]);
    const [saved] = await tx.query<{ name: string }>(
      "SELECT name FROM names WHERE group_id = $1 AND address = $2",
      [id, address],
    );
    if (saved) return saved.name;

    const [names] = await tx.query<{ count: number }>(
      "SELECT count(*) FROM names WHERE group_id = $1",
      [id],
    );
    if (names && names.count >= MAX_NAMES) {
      throw new HttpError(409, "TOO_MANY_NAMES", "This group cannot take more names");
    }
    await tx.query("INSERT INTO names (group_id, address, name) VALUES ($1, $2, $3)", [
      id,
      address,
      name,
    ]);
    return name;
  });
}
