// Live2D 悬浮层的协议类型
//
// 与后端 live2dPatchOut / live2dSnapshotOut 逐字对应，服务端按元组下发（一条 patch 8 行，每行省 20 多字节）
// 这里的行类型是定长元组，改成 interface 要连带改后端

export type Live2DModelKind = 'builtin' | 'url' | 'room'

/**
 * 整行模型数据，快照的 models 与 patch 的 add 共用
 * [socketId, name, kind, modelId, scale, ord, x, y, aspectRatio, mouth, eyes, dragX, dragY, form, brow, roll,
 *  headX, headY, offX, offY, depth, gazeX, gazeY, eyeLeft, eyeRight, flags]
 *
 * ord 是服务端分配的排位序号，客户端据此等距摆位，位置本身不广播
 * scale 与 dragX/dragY 已不再使用，大小与位置都是本机偏好，字段留着是因为服务端仍按固定形状下发
 * 第 9、10 位是动捕的张嘴幅度与睁眼程度，没开动捕的成员一直是 0 / 1
 * 第 14~16 位是表情细节与歪头，0~1 编码、0.5 为中性
 * 第 17~25 位是 3D 头部与眼球，追加在末尾，老客户端按下标读前面的项不会错位
 * 第 26 位是可用性位掩码（LIVE2D_POSE_FLAG），区分「正对镜头」与「没开 3D」
 */
export type Live2DRow = [
  string,
  string,
  Live2DModelKind,
  string,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number?,
  number?,
  number?,
  number?,
  number?,
  number?,
  number?,
  number?,
  number?,
  number?,
]

/**
 * patch 里的指针增量，只有变动的字段
 * [socketId, x, y, aspectRatio, m?, e?, form?, brow?, roll?,
 *  headX?, headY?, offX?, offY?, depth?, gazeX?, gazeY?, eyeL?, eyeR?, flags?]
 *
 * 形状与整行不同：每 100ms 就要发全体成员一遍，带 name/kind 是浪费
 * 第 5 项之后全部可选，服务端只在对方正在动捕（600ms 内收到过面部数据）时才带
 * 缺省即这一帧没带，接收端不能当成 0
 */
export type Live2DStateRow = [
  string,
  number,
  number,
  number,
  number?,
  number?,
  number?,
  number?,
  number?,
  number?,
  number?,
  number?,
  number?,
  number?,
  number?,
  number?,
  number?,
  number?,
  number?,
]

/**
 * patch 里的拖拽偏移行：[socketId, dx, dy]
 *
 * 本端不再读取，位置是本机偏好；类型保留是因为服务端仍按这个形状转发给老客户端
 */
export type Live2DDragRow = [string, number, number]

/**
 * 姿态数组尾部的可用性标志（p[12]）
 *
 * 用位掩码而不是布尔，因为只有数字能进这条热路径
 * 关掉 3D 的发送端会带中值 0.5，接收端必须区分「没开 3D」与「正对镜头」
 */
export const LIVE2D_POSE_FLAG = {
  HEAD: 1,
  EYE: 2,
} as const

export interface Live2DPeer {
  sid: string
  name: string
  kind: Live2DModelKind
  modelId: string
  /**
   * 服务端名册里的缩放，不用于渲染（大小是本机偏好，见 core/peer-scale）
   * 留着是为了按下标对齐协议
   */
  scale: number
  ord: number
  /** 归一化注视目标（发送端视口，0~1） */
  x: number
  y: number
  /** 发送端视口宽高比 */
  ar: number
  /** 张嘴幅度 0~1（动捕） */
  mouth: number
  /** 睁眼程度 0~1（动捕） */
  eyes: number
  /** 嘴形 0~1，0.5 中性，大于笑、小于撇嘴（动捕） */
  form: number
  /** 眉毛 0~1，0.5 中性，大于挑眉、小于皱眉（动捕） */
  brow: number
  /** 滚转 0~1，0.5 端正，小于向左倒、大于向右倒（动捕） */
  roll: number
  /** 3D 偏航 0~1，0.5 正对镜头（动捕，老服务端没有这一项） */
  headX: number
  /** 3D 俯仰 0~1，0.5 平视 */
  headY: number
  /** 6DOF 平移视差 0~1，0.5 居中 */
  offX: number
  offY: number
  /** 深度 0~1，0.5 为标定距离、>0.5 靠近镜头 */
  depth: number
  /** 眼球方向 0~1，0.5 居中 */
  gazeX: number
  gazeY: number
  /** 左/右眼睁开程度 0~1，1 表示全睁 */
  eyeLeft: number
  eyeRight: number
  /** 3D 头部这一帧是否有效（快照里的掩码位） */
  headActive: boolean
  /** 眼球跟随这一帧是否有效 */
  eyeActive: boolean
}

export interface Live2DSnapshotPayload {
  roomId: string
  models?: Live2DRow[]
  /** 房间级策略跟着快照一起下发，省一次往返 */
  policy?: Partial<Live2DPolicy>
}

/**
 * 房间级角色策略，房主设定，全房间生效
 *
 * 这是协作约定而不是安全边界，改客户端最多影响自己看到的画面
 */
export interface Live2DPolicy {
  /** 允许成员开启摄像头动捕 */
  allowFace: boolean
  /** 对观众显示角色，房主自己永远看得到，否则没法再右键改回来 */
  showToViewers: boolean
  /** 统一角色：全房间都显示房主选的那个模型 */
  unified: boolean
  unifiedKind?: Live2DModelKind
  unifiedId?: string
}

export const LIVE2D_DEFAULT_POLICY: Live2DPolicy = {
  allowFace: true,
  showToViewers: true,
  unified: false,
}

/** 策略广播的信封，带 roomId 便于丢弃别的房间的包 */
export interface Live2DPolicyPayload {
  roomId: string
  policy?: Partial<Live2DPolicy>
}

export interface Live2DPatchPayload {
  roomId: string
  /** 指针与面部更新 */
  u?: Live2DStateRow[]
  /** 被移除的 socketId */
  r?: string[]
  /** 新增或换模型的成员 */
  add?: Live2DRow[]
  /** 拖拽偏移变化 */
  d?: Live2DDragRow[]
}

/**
 * 瞬时动作：表情（e）与动作组（g + i）共用一个通道
 *
 * 服务端原样广播，不做语义解释；同一个模型在各端解析出的下标一致
 */
export interface Live2DActionPayload {
  roomId: string
  sid: string
  /** 表情下标，动作帧没有这个字段 */
  e?: number
  /** 动作组名（motions 的 key，如 "Idle"），表情帧没有 */
  g?: string
  /** 动作在组内的下标 */
  i?: number
}

export interface Live2DConfigAck {
  success: boolean
  message?: string
  data?: { models?: Live2DRow[] }
}

/**
 * 正在使用的公共库模型被删了的通知
 *
 * 只带 modelId，由客户端比对是否自己的选择；被摘掉的成员已由同批 rem 行移出
 */
export interface Live2DModelRemovedPayload {
  roomId: string
  modelId: string
}

/** 戳一下的广播：from 是发起人，target 是被戳的角色 */
export interface Live2DPokePayload {
  roomId: string
  from: string
  target: string
}

export function rowToPeer(row: Live2DRow): Live2DPeer {
  return {
    sid: String(row[0] ?? ''),
    name: String(row[1] ?? ''),
    kind: (row[2] as Live2DModelKind) ?? 'builtin',
    modelId: String(row[3] ?? ''),
    scale: Number(row[4] ?? 1) || 1,
    ord: Number(row[5] ?? 0) || 0,
    x: clampUnit(Number(row[6])),
    y: clampUnit(Number(row[7])),
    ar: Number(row[8] ?? 1.78) || 1.78,
    mouth: clampUnit(Number(row[9] ?? 0)),
    eyes: clampUnit(Number(row[10] ?? 1)),
    // 第 11、12 位（dragX/dragY）跳过：位置是本机偏好，老客户端可能还在发但没人读
    // 缺这三项（老服务端）时 clampUnit 对 NaN 兜底给 0.5，不会让模型歪头或皱眉
    form: clampUnit(Number(row[13])),
    brow: clampUnit(Number(row[14])),
    roll: clampUnit(Number(row[15])),
    // 3D 头部与眼球：老服务端没有这几项，clampUnit 的 NaN 兜底给 0.5 居中
    // 眼睁开程度的中性是 1 而不是 0.5，单独兜底
    headX: clampUnit(Number(row[16])),
    headY: clampUnit(Number(row[17])),
    offX: clampUnit(Number(row[18])),
    offY: clampUnit(Number(row[19])),
    depth: clampUnit(Number(row[20])),
    gazeX: clampUnit(Number(row[21])),
    gazeY: clampUnit(Number(row[22])),
    eyeLeft: clampOpen(Number(row[23])),
    eyeRight: clampOpen(Number(row[24])),
    // 第 26 位是可用性掩码，老服务端没有，按都没开处理
    headActive: (Number(row[25] ?? 0) & LIVE2D_POSE_FLAG.HEAD) !== 0,
    eyeActive: (Number(row[25] ?? 0) & LIVE2D_POSE_FLAG.EYE) !== 0,
  }
}

/** 睁眼程度：缺省（NaN）按全睁，不是 0.5 */
function clampOpen(v: number): number {
  if (!Number.isFinite(v)) return 1
  if (v < 0) return 0
  if (v > 1) return 1
  return v
}

function clampUnit(v: number): number {
  if (!Number.isFinite(v)) return 0.5
  if (v < 0) return 0
  if (v > 1) return 1
  return v
}
