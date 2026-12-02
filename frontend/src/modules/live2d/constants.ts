// 房间悬浮层（Live2D）的常量
//
// 事件名与 backend-go/internal/room/live2d_handlers.go 一一对应，改名必须两边同步

export const LIVE2D_EVENT = {
  /** C→S：声明或清空自己的模型，低频，有 ack */
  CONFIG: 'live2d-config',
  /** C→S：指针位置，高频，无 ack */
  STATE: 'live2d-state',
  /**
   * C→S：拖拽偏移
   *
   * 客户端不再发送，事件名保留是因为服务端仍在注册并转发老客户端，前端收到直接丢弃（见 useLive2DSync）
   */
  DRAG: 'live2d-drag',
  /** C→S：挂载或重连后补拉全量快照 */
  REQUEST: 'live2d-request',
  /** 表情与动作：C→S 触发，S→C 立刻广播给全房间，不走 patch 合并 */
  ACTION: 'live2d-action',
  /** S→C：全量快照，只回发起者 */
  SNAPSHOT: 'live2d-snapshot',
  /** S→C：服务端 100ms 合并后的增量 */
  PATCH: 'live2d-patch',
  /** C→S：房主修改房间级策略，有 ack */
  POLICY_SET: 'live2d-policy-set',
  /** S→C：房间级策略变更，含下发回执，房主自己也会收到 */
  POLICY: 'live2d-policy',
  /**
   * S→C：正在使用的公共库模型被删掉了
   *
   * 与 SNAPSHOT/PATCH 不同，这条表示选择失效；服务端先下发 rem 行清掉画面，再补这一条说明原因
   */
  MODEL_REMOVED: 'live2d-model-removed',
  /**
   * 戳一下别人的角色：C→S 上报目标，S→C 广播给全房间
   *
   * 上下行同名，服务端只做资格与频控判定，不关心里面是什么动作
   */
  POKE: 'live2d-poke',
} as const

/** 上行频率，服务端单连接有 40ms 门限，这里留余量 */
export const LIVE2D_STATE_HZ = 15
export const LIVE2D_STATE_INTERVAL_MS = Math.round(1000 / LIVE2D_STATE_HZ)

/** 指针移动小于该阈值就不发，归一化后约 0.2% 屏宽 */
export const LIVE2D_STATE_EPSILON = 0.002

/**
 * 停手后多久把大小写回本机偏好
 *
 * 滑杆每档 0.05，拖一次能经过二三十个值；250ms 是停手即记与拖动中途不被截断的折中
 * 画面由渲染器的 setSelfScale 实时跟手，这里只决定何时落 localStorage
 */
export const LIVE2D_SCALE_COMMIT_MS = 250

/**
 * 面部数据的有效期
 *
 * 超过这个时间没收到嘴型或睁眼数据就认为对方不再动捕，参数还给引擎
 * 比上报间隔 66ms 宽得多，只用于断流判断
 */
export const LIVE2D_FACE_TTL_MS = 1200

/** 房间内模型上限，与后端 live2dMaxModels 一致 */
export const LIVE2D_MAX_MODELS = 12

/**
 * 名字标签检查谁在说话的间隔
 *
 * 语音电平本身 200ms 一档，标签只是提示；状态没变化时不触发渲染（见 useSpeakingSids）
 */
export const LIVE2D_SPEAKING_POLL_MS = 300

/** 被戳的抖动时长，短到像反射、长到能看清；再长会和 idle 呼吸撞在一起 */
export const LIVE2D_POKE_MS = 450

/** 同时渲染的上限，超过只渲染最近活跃的若干个 */
export const LIVE2D_MAX_RENDERED = 6
/** 空闲多少毫秒后进入轻摆本地动画，不上行 */
export const LIVE2D_IDLE_MS = 3000

/**
 * 6DOF 平移视差的最大幅度（相对模型包围盒宽高）
 *
 * 放大到整个人在平移会像窗口在抖，0.06/0.04 只够让侧面轮廓有立体感
 */
export const LIVE2D_PARALLAX_X = 0.06
export const LIVE2D_PARALLAX_Y = 0.04

/** 前后移动映射成缩放的最大幅度，±5% */
export const LIVE2D_DEPTH_SCALE = 0.05

/** 模型在画面里的高度占比（相对视口高），半身像的常见观感 */
export const LIVE2D_MODEL_HEIGHT_RATIO = 0.42

/**
 * 模型加载超时
 *
 * 4K 素材的 moc3 与多张 4096 贴图解码再加 GPU 上传要好几秒，8 秒会误判失败只剩占位卡
 * 真正的失败（404、CORS、模型损坏）是立刻返回的，不会拖满超时
 */
export const LIVE2D_LOAD_TIMEOUT_MS = 45000
