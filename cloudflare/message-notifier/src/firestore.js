// Minimal Firestore REST client: just the four calls the notifier needs.
// Admin (service account) access bypasses security rules, like firebase-admin.

// Firestore REST wraps every value in a type tag, e.g. {integerValue: "3"}.
// Note integers arrive as strings, so they must be converted.
export function decodeValue(v) {
  if (v == null) return null;
  if ('stringValue' in v) return v.stringValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return v.doubleValue;
  if ('booleanValue' in v) return v.booleanValue;
  if ('timestampValue' in v) return new Date(v.timestampValue);
  if ('nullValue' in v) return null;
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(decodeValue);
  if ('mapValue' in v) return decodeFields(v.mapValue.fields || {});
  return null; // reference/geo/bytes: not used by the notifier
}

export function decodeFields(fields) {
  const out = {};
  for (const [k, v] of Object.entries(fields || {})) out[k] = decodeValue(v);
  return out;
}

// `origin` is overridable only so tests can point at the Firestore emulator.
export function createFirestore({ projectId, token, fetchImpl = fetch,
  origin = 'https://firestore.googleapis.com' }) {
  const root = `projects/${projectId}/databases/(default)/documents`;
  const base = `${origin}/v1/${root}`;
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

  async function call(url, init) {
    const res = await fetchImpl(url, { headers, ...init });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      const err = new Error(`Firestore ${res.status}: ${body.slice(0, 300)}`);
      err.status = res.status;
      throw err;
    }
    return res.json();
  }

  return {
    // Returns decoded fields, or null if the document doesn't exist.
    async getDoc(path) {
      try {
        const doc = await call(`${base}/${path}`, { method: 'GET' });
        return decodeFields(doc.fields);
      } catch (err) {
        if (err.status === 404) return null;
        throw err;
      }
    },

    // Documents in `collection` with after < field <= before, oldest first,
    // at most `limit`, returning only `fields` (keeps memory bounded even if
    // members write huge or future-dated docs).
    async queryUpdatedBetween(collection, field, after, before, { limit, fields }) {
      const range = (op, d) => ({
        fieldFilter: { field: { fieldPath: field }, op, value: { timestampValue: d.toISOString() } }
      });
      const rows = await call(`${base}:runQuery`, {
        method: 'POST',
        body: JSON.stringify({
          structuredQuery: {
            from: [{ collectionId: collection }],
            select: { fields: fields.map((f) => ({ fieldPath: f })) },
            where: {
              compositeFilter: {
                op: 'AND',
                filters: [range('GREATER_THAN', after), range('LESS_THAN_OR_EQUAL', before)]
              }
            },
            orderBy: [{ field: { fieldPath: field }, direction: 'ASCENDING' }],
            limit
          }
        })
      });
      // runQuery returns one row per doc; a row without `document` is just a
      // progress marker (e.g. when there are no results).
      return rows.filter((r) => r.document).map((r) => ({
        id: r.document.name.split('/').pop(),
        data: decodeFields(r.document.fields)
      }));
    },

    // Fetch many docs of one collection in a single request.
    // Returns Map id -> decoded fields (missing docs map to null).
    async batchGet(collection, ids) {
      const result = new Map();
      if (ids.length === 0) return result;
      const rows = await call(`${base}:batchGet`, {
        method: 'POST',
        body: JSON.stringify({ documents: ids.map((id) => `${root}/${collection}/${id}`) })
      });
      for (const r of rows) {
        if (r.found) result.set(r.found.name.split('/').pop(), decodeFields(r.found.fields));
        else if (r.missing) result.set(r.missing.split('/').pop(), null);
      }
      return result;
    },

    // Set one timestamp field, creating the doc if needed (like set merge).
    async setTimestamp(path, field, date) {
      const mask = `updateMask.fieldPaths=${encodeURIComponent(field)}`;
      await call(`${base}/${path}?${mask}`, {
        method: 'PATCH',
        body: JSON.stringify({ fields: { [field]: { timestampValue: date.toISOString() } } })
      });
    }
  };
}
