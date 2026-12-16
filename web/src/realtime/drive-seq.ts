import { requireData } from '../api/result';
import {
  getQuerySeq,
  recordQuerySeq,
  recordQuerySeqValue,
  subscribeQuerySeq,
  type QuerySeqTarget,
} from '../api/query-seq';

export type DriveQuerySeqTarget = QuerySeqTarget;

export const recordDriveQuerySeqValue = recordQuerySeqValue;
export const recordDriveQuerySeq = recordQuerySeq;
export const getDriveQuerySeq = getQuerySeq;
export const subscribeDriveQuerySeq = subscribeQuerySeq;

export function requireDriveData<T>(
  result: { response: Response; error?: unknown; data?: T },
  target?: DriveQuerySeqTarget,
): T {
  const data = requireData(result);
  if (target) {
    recordQuerySeq(result.response, target);
  }
  return data;
}
