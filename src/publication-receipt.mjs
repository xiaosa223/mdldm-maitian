import { MANAGED } from './publish-manifest.mjs';

export function publicationPhase(platform, receipt) {
  const status = String(receipt.status || '').trim();
  if (/拒绝|拒审|退回|审核不通过|未通过|投稿失败/.test(status)) return 'rejected';
  if (/私密|仅自己|仅粉丝|未公开|草稿/.test(status)) return null;
  if (/审核/.test(status) && !/审核通过/.test(status)) return 'reviewing';
  if (/转码|处理中/.test(status)) return 'processing';
  if (/定时|已安排/.test(status)) return 'scheduled';
  if (receipt.publicEvidence && receipt.url) return 'published';
  if (/^(?:已发布|已上线|公开|审核通过)$/.test(status) || receipt.url) {
    return MANAGED.includes(platform) ? 'verification_pending' : 'published';
  }
  return null;
}
