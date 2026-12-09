// ============================================================================
// Firestore REST API Client (CP-15 corrected)
// ----------------------------------------------------------------------------
// CP-15 corrections:
//   1. runQuery endpoint uses the PARENT document path + :runQuery (not the
//      collection path + :runQuery). This is required for nested collections.
//   2. Pagination cursor uses the proper Firestore cursor object format
//      { values: [...], before: false } instead of a raw array.
//   3. mergeFields field paths are URL-encoded.
//   4. Integer decoding guards against unsafe numeric values.
//   5. Error messages mask raw Firestore/Google error bodies.
// ============================================================================

import { getAccessToken } from "./google-auth";

const FIRESTORE_BASE = "https://firestore.googleapis.com/v1";

function documentsUrl(projectId: string): string {
  return `${FIRESTORE_BASE}/projects/${projectId}/databases/(default)/documents`;
}

/**
 * Returns the Firestore document RESOURCE NAME (not a URL) for a relative
 * document path. The resource name is the format required by the batchGet
 * `documents` field and the commit `writes[].update.name` field:
 *
 *   projects/{projectId}/databases/(default)/documents/{relativePath}
 *
 * NOTE: This must NOT be a full URL (no https:// prefix). Firestore rejects
 * full URLs in the batchGet `documents` array with:
 *   "Document name ... lacks 'projects' at index 0."
 * The document ID segments in the resource name are RAW (not URL-encoded) —
 * URL encoding is only for HTTP URL paths, not for resource names in JSON
 * request bodies.
 */
function docResourceName(projectId: string, relativePath: string): string {
  return `projects/${projectId}/databases/(default)/documents/${relativePath}`;
}

// ---------------------------------------------------------------------------
// Path helpers — extract parent path and collection ID from a nested path.
// For "bank/data/transactions", parent = "bank/data", collectionId = "transactions".
// ---------------------------------------------------------------------------

function splitCollectionPath(collectionPath: string): { parent: string; collectionId: string } {
  const segments = collectionPath.split("/").filter(Boolean);
  const collectionId = segments.pop() as string;
  const parent = segments.join("/");
  return { parent, collectionId };
}

/**
 * Builds the runQuery URL for a given collection path.
 * For nested collections like "bank/data/transactions", the URL is:
 *   .../documents/bank/data:runQuery
 * The collectionId is passed in the structuredQuery.from field.
 */
function runQueryUrl(projectId: string, collectionPath: string): string {
  const { parent } = splitCollectionPath(collectionPath);
  const base = documentsUrl(projectId);
  return parent ? `${base}/${parent}:runQuery` : `${base}:runQuery`;
}

// ---------------------------------------------------------------------------
// Error masking — wraps raw Firestore/Google error bodies in a generic message.
// Prevents internal error details from leaking to API callers.
// ---------------------------------------------------------------------------

function maskFirestoreError(operation: string, status: number, rawBody: string): Error {
  // Log the raw error for debugging (visible in wrangler tail / Cloudflare dashboard).
  console.error(`Firestore ${operation} failed (${status}):`, rawBody);
  // Return a generic error to the caller — no raw body leakage.
  return new Error(`Firestore ${operation} failed (HTTP ${status}).`);
}

// ---------------------------------------------------------------------------
// Firestore value encoding (JS → Firestore JSON)
// ---------------------------------------------------------------------------

export function toFirestoreValue(value: unknown): Record<string, unknown> {
  if (value === null || value === undefined) {
    return { nullValue: null };
  }
  if (typeof value === "boolean") {
    return { booleanValue: value };
  }
  if (typeof value === "number") {
    if (Number.isInteger(value) && Math.abs(value) < Number.MAX_SAFE_INTEGER) {
      return { integerValue: String(value) };
    }
    return { doubleValue: value };
  }
  if (typeof value === "string") {
    return { stringValue: value };
  }
  if (value instanceof Date) {
    return { timestampValue: value.toISOString() };
  }
  if (Array.isArray(value)) {
    return {
      arrayValue: { values: value.map(toFirestoreValue) },
    };
  }
  if (typeof value === "object") {
    const fields: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      fields[k] = toFirestoreValue(v);
    }
    return { mapValue: { fields } };
  }
  throw new Error(`Unsupported Firestore value type: ${typeof value}`);
}

// ---------------------------------------------------------------------------
// Firestore value decoding (Firestore JSON → JS)
// CP-15: integer decoding guards against unsafe numeric values.
// ---------------------------------------------------------------------------

export function fromFirestoreValue(value: Record<string, unknown>): unknown {
  if (value === null || value === undefined) {
    return null;
  }
  if ("nullValue" in value) return null;
  if ("booleanValue" in value) return value.booleanValue;
  if ("integerValue" in value) {
    const raw = value.integerValue;
    if (typeof raw === "string") {
      const num = Number(raw);
      // If the integer exceeds MAX_SAFE_INTEGER, return the string to avoid
      // precision loss. Callers that need exact large integers should handle
      // string values. For banking minor-unit amounts, this should never
      // trigger (max ~9 trillion cents = 90 billion USD).
      if (!Number.isSafeInteger(num)) {
        return raw; // Return the string representation for very large integers.
      }
      return num;
    }
    return Number(raw);
  }
  if ("doubleValue" in value) return value.doubleValue;
  if ("stringValue" in value) return value.stringValue;
  if ("timestampValue" in value) return value.timestampValue;
  if ("bytesValue" in value) return value.bytesValue;
  if ("referenceValue" in value) return value.referenceValue;
  if ("geoPointValue" in value) return value.geoPointValue;
  if ("arrayValue" in value) {
    const arr = (value.arrayValue as { values?: unknown[] }).values;
    return arr ? arr.map((v) => fromFirestoreValue(v as Record<string, unknown>)) : [];
  }
  if ("mapValue" in value) {
    const fields = (value.mapValue as { fields?: Record<string, unknown> }).fields;
    if (!fields) return {};
    const obj: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(fields)) {
      obj[k] = fromFirestoreValue(v as Record<string, unknown>);
    }
    return obj;
  }
  return undefined;
}

export function decodeDocument(doc: {
  name?: string;
  fields?: Record<string, unknown>;
  createTime?: string;
  updateTime?: string;
}): { id: string; data: Record<string, unknown> } {
  const name = doc.name || "";
  const id = name.split("/").pop() || "";
  const data: Record<string, unknown> = {};
  if (doc.fields) {
    for (const [k, v] of Object.entries(doc.fields)) {
      data[k] = fromFirestoreValue(v as Record<string, unknown>);
    }
  }
  return { id, data };
}

// ---------------------------------------------------------------------------
// Operator normalization — translates JavaScript-style operators to the
// Firestore REST structuredQuery fieldFilter.op enum values.
// ---------------------------------------------------------------------------
// Firestore REST expects uppercase enum values:
//   EQUAL, NOT_EQUAL, GREATER_THAN, GREATER_THAN_OR_EQUAL,
//   LESS_THAN, LESS_THAN_OR_EQUAL, ARRAY_CONTAINS, ARRAY_CONTAINS_ANY,
//   IN, NOT_IN.
//
// Some callers pass JavaScript-style operators ("==", "!=", ">", etc.) while
// others pass Firestore-native enums ("EQUAL", "GREATER_THAN_OR_EQUAL").
// This function normalizes BOTH forms to the correct Firestore enum so
// callers can use whichever is more natural. Passing "==" directly to the
// REST API causes:
//   400 "Invalid value at 'structured_query.where.field_filter.op'"
//
// Unsupported operators throw — never silently pass through an invalid value.
const OPERATOR_MAP: Record<string, string> = {
  // JavaScript-style
  "==": "EQUAL",
  "!=": "NOT_EQUAL",
  ">": "GREATER_THAN",
  ">=": "GREATER_THAN_OR_EQUAL",
  "<": "LESS_THAN",
  "<=": "LESS_THAN_OR_EQUAL",
  "array-contains": "ARRAY_CONTAINS",
  "array-contains-any": "ARRAY_CONTAINS_ANY",
  in: "IN",
  "not-in": "NOT_IN",
  // Firestore-native enums (pass through unchanged)
  EQUAL: "EQUAL",
  NOT_EQUAL: "NOT_EQUAL",
  GREATER_THAN: "GREATER_THAN",
  GREATER_THAN_OR_EQUAL: "GREATER_THAN_OR_EQUAL",
  LESS_THAN: "LESS_THAN",
  LESS_THAN_OR_EQUAL: "LESS_THAN_OR_EQUAL",
  ARRAY_CONTAINS: "ARRAY_CONTAINS",
  ARRAY_CONTAINS_ANY: "ARRAY_CONTAINS_ANY",
  IN: "IN",
  NOT_IN: "NOT_IN",
};

function normalizeOperator(op: string): string {
  const normalized = OPERATOR_MAP[op];
  if (!normalized) {
    throw new Error(
      `Unsupported Firestore query operator: "${op}". ` +
        `Supported: ==, !=, >, >=, <, <=, array-contains, array-contains-any, in, not-in, ` +
        `or the Firestore enum equivalents (EQUAL, NOT_EQUAL, ...).`
    );
  }
  return normalized;
}

function buildCursor(values: unknown[]): Record<string, unknown> {
  return {
    values: values.map((v) => toFirestoreValue(v)),
    before: false, // startAfter → before: false
  };
}

// ---------------------------------------------------------------------------
// FirestoreClient
// ---------------------------------------------------------------------------

export class FirestoreClient {
  constructor(
    private projectId: string,
    private clientEmail: string,
    private privateKey: string
  ) {}

  private async authHeaders(): Promise<Record<string, string>> {
    const token = await getAccessToken(this.clientEmail, this.privateKey);
    return {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    };
  }

  async getDoc(path: string): Promise<Record<string, unknown> | null> {
    const url = `${documentsUrl(this.projectId)}/${path}`;
    const res = await fetch(url, { headers: await this.authHeaders() });

    if (res.status === 404) return null;
    if (!res.ok) {
      const errorBody = await res.text();
      throw maskFirestoreError("getDoc", res.status, errorBody);
    }

    const doc = await res.json();
    const { data } = decodeDocument(doc as Parameters<typeof decodeDocument>[0]);
    return data;
  }

  async createDoc(
    collectionPath: string,
    data: Record<string, unknown>
  ): Promise<{ id: string; data: Record<string, unknown> }> {
    const url = `${documentsUrl(this.projectId)}/${collectionPath}`;
    const body = {
      fields: Object.fromEntries(
        Object.entries(data).map(([k, v]) => [k, toFirestoreValue(v)])
      ),
    };

    const res = await fetch(url, {
      method: "POST",
      headers: await this.authHeaders(),
      body: JSON.stringify(body),
    });

    if (!res.ok) {
      const errorBody = await res.text();
      throw maskFirestoreError("createDoc", res.status, errorBody);
    }

    const doc = await res.json();
    return decodeDocument(doc as Parameters<typeof decodeDocument>[0]);
  }

  async updateDoc(
    path: string,
    data: Record<string, unknown>,
    options?: { mergeFields?: string[] }
  ): Promise<void> {
    // CP-15: URL-encode each field path to prevent injection via field names
    // containing &, =, or other URL-significant characters.
    const updateMask = options?.mergeFields
      ? `?${options.mergeFields.map((f) => `updateMask.fieldPaths=${encodeURIComponent(f)}`).join("&")}`
      : "";
    const url = `${documentsUrl(this.projectId)}/${path}${updateMask}`;
    const body = {
      fields: Object.fromEntries(
        Object.entries(data).map(([k, v]) => [k, toFirestoreValue(v)])
      ),
    };

    const res = await fetch(url, {
      method: "PATCH",
      headers: await this.authHeaders(),
      body: JSON.stringify(body),
    });

    if (!res.ok) {
      const errorBody = await res.text();
      throw maskFirestoreError("updateDoc", res.status, errorBody);
    }
  }

  // --------------------------------------------------------------------------
  // queryByField — CP-15: uses the correct runQuery endpoint for nested paths.
  // --------------------------------------------------------------------------

  async queryByField(
    collectionPath: string,
    field: string,
    op: string,
    value: unknown
  ): Promise<Array<{ id: string; data: Record<string, unknown> }>> {
    const { collectionId } = splitCollectionPath(collectionPath);
    const url = runQueryUrl(this.projectId, collectionPath);

    const filter = {
      fieldFilter: {
        field: { fieldPath: field },
        op: normalizeOperator(op),
        value: toFirestoreValue(value),
      },
    };

    const res = await fetch(url, {
      method: "POST",
      headers: await this.authHeaders(),
      body: JSON.stringify({
        structuredQuery: {
          from: [{ collectionId }],
          where: filter,
        },
      }),
    });

    if (!res.ok) {
      const errorBody = await res.text();
      throw maskFirestoreError("queryByField", res.status, errorBody);
    }

    const results = await res.json();
    const docs: Array<{ id: string; data: Record<string, unknown> }> = [];
    for (const result of results as Array<Record<string, unknown>>) {
      if (result.document) {
        docs.push(decodeDocument(result.document as Parameters<typeof decodeDocument>[0]));
      }
    }
    return docs;
  }

  // --------------------------------------------------------------------------
  // runStructuredQuery — CP-15: correct endpoint + cursor format.
  // --------------------------------------------------------------------------

  async runStructuredQuery(
    collectionPath: string,
    options: {
      filters?: Array<{ field: string; op: string; value: unknown }>;
      orderBy?: Array<{ field: string; direction: "ASCENDING" | "DESCENDING" }>;
      limit?: number;
      startAfter?: Array<unknown>;
    }
  ): Promise<Array<{ id: string; data: Record<string, unknown> }>> {
    const { collectionId } = splitCollectionPath(collectionPath);
    const url = runQueryUrl(this.projectId, collectionPath);

    // Build the where clause.
    let where: Record<string, unknown> | undefined;
    if (options.filters && options.filters.length > 0) {
      if (options.filters.length === 1) {
        const f = options.filters[0];
        where = {
          fieldFilter: {
            field: { fieldPath: f.field },
            op: normalizeOperator(f.op),
            value: toFirestoreValue(f.value),
          },
        };
      } else {
        where = {
          compositeFilter: {
            op: "AND",
            filters: options.filters.map((f) => ({
              fieldFilter: {
                field: { fieldPath: f.field },
                op: normalizeOperator(f.op),
                value: toFirestoreValue(f.value),
              },
            })),
          },
        };
      }
    }

    // Build the orderBy clause.
    const orderBy = options.orderBy?.map((o) => ({
      field: { fieldPath: o.field },
      direction: o.direction,
    }));

    // CP-15: Build the cursor as a proper Firestore cursor object.
    let startAfterCursor: Record<string, unknown> | undefined;
    if (options.startAfter && options.startAfter.length > 0) {
      startAfterCursor = buildCursor(options.startAfter);
    }

    // Assemble the structured query.
    const structuredQuery: Record<string, unknown> = {
      from: [{ collectionId }],
    };
    if (where) structuredQuery.where = where;
    if (orderBy) structuredQuery.orderBy = orderBy;
    if (options.limit !== undefined) structuredQuery.limit = options.limit;
    if (startAfterCursor) structuredQuery.startAfter = startAfterCursor;

    const res = await fetch(url, {
      method: "POST",
      headers: await this.authHeaders(),
      body: JSON.stringify({ structuredQuery }),
    });

    if (!res.ok) {
      const errorBody = await res.text();
      throw maskFirestoreError("runStructuredQuery", res.status, errorBody);
    }

    const results = await res.json();
    const docs: Array<{ id: string; data: Record<string, unknown> }> = [];
    for (const result of results as Array<Record<string, unknown>>) {
      if (result.document) {
        docs.push(decodeDocument(result.document as Parameters<typeof decodeDocument>[0]));
      }
    }
    return docs;
  }

  // --------------------------------------------------------------------------
  // Transaction support
  // --------------------------------------------------------------------------

  async beginTransaction(): Promise<string> {
    const url = `${documentsUrl(this.projectId)}/:beginTransaction`;
    const res = await fetch(url, {
      method: "POST",
      headers: await this.authHeaders(),
      body: JSON.stringify({ options: { readWrite: {} } }),
    });
    if (!res.ok) {
      const errorBody = await res.text();
      throw maskFirestoreError("beginTransaction", res.status, errorBody);
    }
    const body = (await res.json()) as { transaction?: string };
    if (!body.transaction) throw new Error("Firestore beginTransaction returned no transaction ID.");
    return body.transaction;
  }

  async getDocInTransaction(
    path: string,
    transaction: string
  ): Promise<{ data: Record<string, unknown> | null; updateTime?: string }> {
    const url = `${documentsUrl(this.projectId)}:batchGet`;
    // batchGet's `documents` field expects RESOURCE NAMES, not full URLs.
    // A resource name is: projects/{projectId}/databases/(default)/documents/{path}
    // Using a full URL here causes: "Document name ... lacks 'projects' at index 0."
    const fullPath = docResourceName(this.projectId, path);
    const res = await fetch(url, {
      method: "POST",
      headers: await this.authHeaders(),
      body: JSON.stringify({ documents: [fullPath], transaction }),
    });
    if (!res.ok) {
      const errorBody = await res.text();
      throw maskFirestoreError("batchGet", res.status, errorBody);
    }
    const results = (await res.json()) as Array<{
      found?: { name?: string; fields?: Record<string, unknown>; updateTime?: string };
      missing?: string;
    }>;
    if (results.length === 0 || results[0].missing) return { data: null };
    const found = results[0].found;
    if (!found) return { data: null };
    const { data } = decodeDocument({ name: found.name, fields: found.fields });
    return { data, updateTime: found.updateTime };
  }

  async commit(
    writes: Array<Record<string, unknown>>,
    transaction: string
  ): Promise<void> {
    const url = `${documentsUrl(this.projectId)}:commit`;
    const res = await fetch(url, {
      method: "POST",
      headers: await this.authHeaders(),
      body: JSON.stringify({ writes, transaction }),
    });
    if (!res.ok) {
      const errorBody = await res.text();
      throw maskFirestoreError("commit", res.status, errorBody);
    }
  }

  /**
   * Deletes a document by its relative path. Uses a non-transactional
   * DELETE request. Best-effort — if the document doesn't exist, the
   * 404 is silently ignored.
   */
  async deleteDoc(path: string): Promise<void> {
    const url = `${documentsUrl(this.projectId)}/${path}`;
    const res = await fetch(url, {
      method: "DELETE",
      headers: await this.authHeaders(),
    });
    // 404 is OK — the document doesn't exist (already deleted).
    if (res.status === 404) return;
    if (!res.ok) {
      const errorBody = await res.text();
      throw maskFirestoreError("deleteDoc", res.status, errorBody);
    }
  }

  /**
   * Returns the Firestore document resource name for a relative path.
   * Used by commit writes (writes[].update.name) and batchGet (documents[]).
   * The resource name format is:
   *   projects/{projectId}/databases/(default)/documents/{relativePath}
   *
   * This must NOT return a full URL — Firestore rejects full URLs in the
   * batchGet `documents` array and in commit `update.name` fields.
   */
  docPath(relativePath: string): string {
    return docResourceName(this.projectId, relativePath);
  }
}
