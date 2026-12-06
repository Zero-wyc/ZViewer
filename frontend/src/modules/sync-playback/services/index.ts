/**
 * Sync Playback Services Barrel Export
 *
 * state-merge 负责状态构建与比较，seek-strategy 负责 seek 判断，
 * seek-service 是统一 seek 入口（调用引擎 seekTo，不重建 MediaSource）
 */
export {
  buildStateFromVideo,
  isStateEqual,
  computeStateDiff,
  mergeStateDiff,
  restoreStateSnapshot,
} from './state-merge'

export {
  getAdaptiveSeekThreshold,
  shouldSeekToHost,
  isInBufferedRange,
  isMseStream,
  getGapFromLiveEdge,
  FORWARD_BUFFER_TOLERANCE_SEC,
  HARD_SEEK_THRESHOLD_SEC,
  getCatchUpRate,
  shouldSoftSync,
} from './seek-strategy'

export { executeSeek } from './seek-service'
export type { ExecuteSeekParams, SeekToResult } from './seek-service'

export { seekToResumeTime, canSeekTo } from './resume-seek'
export type { ResumeSeekOptions } from './resume-seek'
