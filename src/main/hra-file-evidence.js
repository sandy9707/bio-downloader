'use strict';
// The transfer engine may consult only metadata seen by the host. A new lookup
// invalidates older access decisions, including replies that arrive out of order.
function createHraFileEvidence({ now = Date.now, ttlMs = 30 * 60_000, maxProjects = 12 } = {}) {
  const projects = new Map();
  function begin(accession) {
    const entry = { files:new Map(), expires:0 };
    projects.delete(accession);
    projects.set(accession, entry);
    if (projects.size > maxProjects) projects.delete(projects.keys().next().value);
    return result => {
      if (projects.get(accession) !== entry || result.access !== 'open' || result.accession !== accession) return;
      for (const file of result.files) {
        if (!file.httpsUrl) continue;
        const url = file.httpsUrl;
        entry.files.set(url, Object.freeze({ ...file, url, accession, access:'open' }));
      }
      entry.expires = now() + ttlMs;
    };
  }
  function get(url) {
    if (typeof url !== 'string') return;
    for (const entry of projects.values()) {
      if (entry.expires > now() && entry.files.has(url)) return entry.files.get(url);
    }
  }
  // Admission expires. An admitted long transfer remains valid until a new
  // lookup invalidates its exact record, including a change in access status.
  function isCurrent(record) {
    return Boolean(record && projects.get(record.accession)?.files.get(record.url) === record);
  }
  return { begin, get, isCurrent };
}
module.exports = { createHraFileEvidence };
