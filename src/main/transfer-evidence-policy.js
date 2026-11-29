'use strict';

const historyFields = ['completed', 'failed', 'active', 'extraction'];
const hasOwn = (value, key) => value !== null && typeof value === 'object' && Object.prototype.hasOwnProperty.call(value, key);

function hasTailEvidence(history) {
  return historyFields.some(field => Array.isArray(history?.[field]) && history[field].some(row => hasOwn(row?.verification, 'tailEvidence')));
}

// Client snapshots are not an evidence authority. This applies only at the
// save/flush IPC boundary, never to the internal store or sendStatus writer.
function projectClientTransferHistory(data, stored, visible = stored) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Invalid transfer history');
  // Phase one deliberately freezes client history writes when host evidence
  // exists, including partial snapshots and terminal acknowledgements. Electron
  // has no host-owned token map; matching client IDs/URLs/tokens proves nothing.
  // A future host-controlled evidence deletion/management API must replace this
  // conservative guard before evidence-bearing histories can be client edited.
  if (hasTailEvidence(stored) || hasTailEvidence(visible)) {
    throw Object.assign(new Error('传输记录包含主机校验证据，禁止客户端覆盖，请使用主机受控管理入口'), { code: 'TRANSFER_EVIDENCE_PROTECTED' });
  }
  const projected = structuredClone(data);
  for (const field of historyFields) {
    if (!Array.isArray(projected[field])) continue; // Existing history validation remains authoritative.
    for (const row of projected[field]) {
      if (hasOwn(row?.verification, 'tailEvidence')) delete row.verification.tailEvidence;
    }
  }
  return projected;
}

module.exports = { projectClientTransferHistory };
