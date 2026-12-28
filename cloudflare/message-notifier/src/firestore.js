// Minimal Firestore REST client: just the four calls the notifier needs.
// Admin (service account) access bypasses security rules, like firebase-admin.

// Firestore timestamps have microsecond precision; Date keeps milliseconds.
// Keep the original string so cursors round-trip exactly (otherwise a doc at
// .123456 would sort after a cursor saved as .123 and be re-sent every run).
export class FsTimestamp extends Date {
  constructor(raw) {
    super(raw);
    this.raw = raw;
  }
}
export const timestampString = (d) => (d instanceof FsTimestamp ? d.raw : d.toISOString());

// Sortable key for a (time, id) cursor: UTC time with the fraction padded to
// nanoseconds, then the id. Compare keys as strings.
export function cursorKey({ time, id }) {
  const m = /^(.*?)(?:\.(\d+))?Z$/.exec(timestampString(time));
  return `${m[1]}.${(m[2] || '').padEnd(9, '0')}Z|${id || ''}`;
}

// Firestore REST wraps every value in a type tag, e.g. {integerValue: "3"}.
// Note integers arrive as strings, so they must be converted.
export function decodeValue(v) {
  if (v == null) return null;
  if ('stringValue' in v) return v.stringValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return v.doubleValue;
  if ('booleanValue' in v) return v.booleanValue;
  if ('timestampValue' in v) return new FsTimestamp(v.timestampValue);
  if ('nullValue' in v) return null;
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(decodeValue);
  if ('mapValue' in v) return decodeFields(v.mapValue.fields || {});
  return null; // reference/geo/bytes: not used by the notifier
}

export function decodeFields(fields) {
  const out = {};
  for (const [k, v] of Object.entries(fields || {})) {
    if (k === '__proto__') continue; // would replace the object's prototype
    out[k] = decodeValue(v);
  }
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

    // One page of `collection`, ordered by (field, document id), starting
    // just after `cursor` ({time, id}; id may be null), with field <= `upto`.
    // Returns at most `limit` docs with only `fields` (bounds memory even if
    // members write huge or future-dated docs).
    async queryPage(collection, field, cursor, upto, { limit, fields }) {
      const startValues = [{ timestampValue: timestampString(cursor.time) }];
      if (cursor.id) startValues.push({ referenceValue: `${root}/${collection}/${cursor.id}` });
      const rows = await call(`${base}:runQuery`, {
        method: 'POST',
        body: JSON.stringify({
          structuredQuery: {
            from: [{ collectionId: collection }],
            select: { fields: fields.map((f) => ({ fieldPath: f })) },
            where: {
              fieldFilter: {
                field: { fieldPath: field },
                op: 'LESS_THAN_OR_EQUAL',
                value: { timestampValue: timestampString(upto) }
              }
            },
            orderBy: [
              { field: { fieldPath: field }, direction: 'ASCENDING' },
              { field: { fieldPath: '__name__' }, direction: 'ASCENDING' }
            ],
            // before: false = start AFTER these values.
            startAt: { values: startValues, before: false },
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

    // Store the notifier cursor plus self-healing state, creating the doc if
    // needed (like set merge). Absent optional fields are cleared.
    async setCursor(path, cursor, { attempts = 0, narrowEnd = null } = {}) {
      const mask = ['lastCheck', 'lastDocId', 'attempts', 'attemptsAt', 'narrowEndTime', 'narrowEndId']
        .map((f) => `updateMask.fieldPaths=${f}`).join('&');
      const fields = {
        lastCheck: { timestampValue: timestampString(cursor.time) },
        attempts: { integerValue: String(attempts) },
        attemptsAt: { stringValue: cursorKey(cursor) }
      };
      if (cursor.id) fields.lastDocId = { stringValue: cursor.id };
      if (narrowEnd) {
        fields.narrowEndTime = { timestampValue: timestampString(narrowEnd.time) };
        if (narrowEnd.id) fields.narrowEndId = { stringValue: narrowEnd.id };
      }
      await call(`${base}/${path}?${mask}`, { method: 'PATCH', body: JSON.stringify({ fields }) });
    }
  };
}
