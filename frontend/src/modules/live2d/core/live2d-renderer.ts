import { Application, Assets, Container, extensions } from 'pixi.js'
import type { Texture } from 'pixi.js'
import type { Live2DEngine, Live2DModelInstance } from './cubism-core'
import {
  LIVE2D_DEPTH_SCALE,
  LIVE2D_FACE_TTL_MS,
  LIVE2D_IDLE_MS,
  LIVE2D_PARALLAX_X,
  LIVE2D_PARALLAX_Y,
  LIVE2D_LOAD_TIMEOUT_MS,
  LIVE2D_MAX_RENDERED,
  LIVE2D_MODEL_HEIGHT_RATIO,
  LIVE2D_POKE_MS,
} from '../constants'
import { alphaForDelta, smooth } from './pointer-map'
import { clampDragOffset, type DragOffset } from './drag'
import { getEntry, listEntries, slotX, type SceneEntry } from './scene'
import {
  resolutionForViewport,
  shouldUpdateResolution,
} from './render-resolution'
import { peerScaleOf } from './peer-scale'
import { pickPokeGroup } from './motion-pick'
import { releaseTextureRefs, retainTextureRefs } from './texture-refs'
import { guardModelRender, type GuardableModel } from './render-guard'
import { pickVisiblePeers } from './visibility'
import {
  FACE_PARAM_SLOTS,
  resolveFaceParam,
  signedToParam,
  unitToParam,
  type FaceParamBindings,
  type ParamBinding,
} from './face-params'
import { t as translate } from '@/i18n'

// PIXI 渲染封装，React 不参与：宿主只负责创建与销毁，每帧的平滑与 focus 都在 ticker 里做
//
// 一个 Application 承载所有模型：浏览器同时存在的 WebGL 上下文有上限（通常 8~16 个），每个还有固定显存开销
// 贴图跨模型共享：引擎走 Assets.load，Pixi 按绝对 URL 缓存 promise，同 URL 得到同一个 Texture 与 GPU 纹理
// 但 model.destroy({ texture: true }) 会连 source 一起销毁，所以所有释放路径都走 disposeModel 按引用计数

// 面部参数绑定全在 face-params（纯函数、可单测）：候选名、模型行程、语义量转参数值
// 这里只保留「什么时候写」的判断

/** 引擎内部对象的最小可用面，只声明会碰到的成员 */
interface InternalModelLike {
  coreModel: {
    setParameterValueById(id: unknown, value: number, weight?: number): void
    /**
     * 参数行程读取（Cubism 标准接口，按下标取）
     *
     * 声明为可选：不同引擎版本的暴露情况未必一致，缺了就退回 NOMINAL_RANGE
     */
    getParameterIndex?(id: unknown): number
    getParameterMinimumValue?(index: number): number
    getParameterDefaultValue?(index: number): number
    getParameterMaximumValue?(index: number): number
  }
  getIdSafe(id: string): unknown
  motionManager?: {
    state?: {
      currentGroup?: string
      currentIndex?: number
      shouldRequestIdleMotion?: () => boolean
    }
    /**
     * 模型有哪些动作组（组名 → 动作数组），引擎从 model3.json 解析好的原始分组
     *
     * 用来给「戳一下」挑一个真实存在的组，写死 tap_body 在没导出该组的模型上等于没反应
     */
    definitions?: Record<string, unknown>
  }
}

interface LoadedModel {
  model: Live2DModelInstance
  /** 加载用的模型地址，用来判断换模型才需要重载 */
  url: string
  /** 首次布局是否已经做过，避免每帧算一次 baseScale */
  baseScale: number
  /**
   * 面部参数绑定（句柄与该模型自己的行程）
   *
   * 模型缺某个参数时对应槽位是 null，给不存在的 id 写值会在 Cubism 核里抛错并中断整帧
   */
  params: FaceParamBindings | null
  /**
   * 上一帧看到的动作（`group#index`），用来发现切换
   * 空串表示当前没有动作在播（动作之间的空档）
   */
  motionKey: string
  /**
   * 被覆盖掉的原生 shouldRequestIdleMotion，可还原
   * 只有按当前 localSid 判定为旁观者的模型才有值
   */
  originalIdleRequest?: () => boolean
  /**
   * 未缩放时的包围盒尺寸，加载时取一次
   *
   * 每帧 getBounds() 要遍历所有 drawable，6 个模型 60fps 的代价不值，精度也够用
   */
  localW: number
  localH: number
  /** 最近一次渲染的无偏移锚点（槽位基准）与像素尺寸，dragOf 用它反算偏移 */
  baseX: number
  baseY: number
  boxW: number
  boxH: number
  /** 实际画出来的锚点（含偏移、不含戳抖），DOM 标签跟随它 */
  px: number
  py: number
  /**
   * 被戳的时刻（Date.now()）
   *
   * 纯本地动画：poke 事件各端都会收到，抖动各自算，不进协议也不进场景
   */
  pokeAt: number
}

export interface RendererOptions {
  engine: Live2DEngine
  mount: HTMLElement
  /** 模型加载失败时通知宿主（宿主渲染占位卡） */
  onModelError?: (sid: string, reason: string) => void
  /**
   * 模型进入或离开加载态时通知宿主
   *
   * 加载最长可等 45 秒，期间画面上只有名字；排队等待也算加载态
   */
  onLoadingChange?: (sid: string, loading: boolean) => void
  /**
   * 本机 socket id
   *
   * 只有本人的模型自动挑 idle 动作并经 onLocalMotion 广播，别人的模型一律等人喂动作
   */
  localSid?: string
  /** 本人模型切换了动作，宿主负责广播给房间 */
  onLocalMotion?: (group: string, index: number) => void
}

export class Live2DRenderer {
  private engine: Live2DEngine
  private app: Application
  private root: Container
  private models = new Map<string, LoadedModel>()
  private loading = new Set<string>()
  private failed = new Map<string, number>()
  /** 每个 sid 上次上报渲染异常的时刻，节流用 */
  private renderErrorAt = new Map<string, number>()
  /**
   * 每个 sid 最近一次要加载的地址
   *
   * 失败后队列里那一条已被取走，重新加载只能靠这里记着地址
   */
  private lastUrl = new Map<string, string>()
  private queue: Array<{ sid: string; url: string }> = []
  private inFlight = 0
  private destroyed = false
  private width = 1
  private height = 1
  private localSid = ''
  private onModelError?: (sid: string, reason: string) => void
  private onLocalMotion?: (group: string, index: number) => void
  private onLoadingChange?: (sid: string, loading: boolean) => void
  /** 已通告为加载中的 sid，避免同一状态重复推给 React */
  private announcedLoading = new Set<string>()
  /** 贴图引用计数，同 URL 的模型共用同一 Texture，计数归零才真正释放显存 */
  private textureRefs = new Map<Texture, number>()
  /**
   * 本人模型的缩放（本机偏好，不同步）
   *
   * 由宿主从 store 推进来，滑杆拖动期间直接调 setSelfScale 跟手，停手后再写回
   */
  private selfScale = 1

  // erasableSyntaxOnly 下不能用参数属性，只能显式赋值
  private constructor(engine: Live2DEngine, app: Application) {
    this.engine = engine
    this.app = app
    this.root = new Container()
    this.app.stage.addChild(this.root)
    this.app.ticker.add(() => this.update())
  }

  static async create(opts: RendererOptions): Promise<Live2DRenderer> {
    const app = new Application()
    await app.init({
      backgroundAlpha: 0,
      antialias: false,
      preference: 'webgl',
      autoDensity: true,
      // 画布按总像素预算超采样，不跟 devicePixelRatio 走：dpr=1 屏上 1x 渲染会把 4096 贴图压成柔光
      // 上限 2x 控制大视口填充率
      resolution: resolutionForViewport(window.innerWidth, window.innerHeight),
      autoStart: true,
      // 不传 resizeTo：画布尺寸由宿主显式给，全屏换父节点时会瞬间算出 0 尺寸
    })
    opts.mount.appendChild(app.canvas)
    // 渲染管道全局只注册一次，重复 add 是幂等的
    extensions.add(opts.engine.Live2DPlugin)

    const renderer = new Live2DRenderer(opts.engine, app)
    renderer.onModelError = opts.onModelError
    renderer.onLocalMotion = opts.onLocalMotion
    renderer.onLoadingChange = opts.onLoadingChange
    renderer.localSid = opts.localSid ?? ''
    return renderer
  }

  /** socket 重连后 id 会变，本机模型的判定要跟着换 */
  setLocalSid(sid: string): void {
    if (this.localSid === sid) return
    this.localSid = sid
    // 判定变了要重新分配谁自己挑动作，否则重连后自己的模型被当成别人的，不再广播动作也不再自己动
    for (const [modelSid, loaded] of this.models) {
      this.applyMotionPolicy(modelSid, loaded)
    }
  }

  /**
   * 改本人模型的大小，本地生效不外发
   *
   * 滑杆每动一档调一次，只改一个数字，下一帧 scaleOf 就用上，不碰网络也不碰名册
   */
  setSelfScale(scale: number): void {
    if (!(scale > 0)) return
    this.selfScale = scale
  }

  resize(width: number, height: number): void {
    if (this.destroyed) return
    const w = Math.max(1, Math.round(width))
    const h = Math.max(1, Math.round(height))
    if (w === this.width && h === this.height) return
    // 模型尺寸是视口高的固定比例，视口一变必须重算，否则仍按大窗尺寸绘制，比视口还高
    for (const loaded of this.models.values()) loaded.baseScale = 0
    this.width = w
    this.height = h
    // 渲染倍率同样要重算，只在小窗创建时算一次的话，拉到 4K 屏上边缘依旧糊
    // 跨过 0.25 档才改：改倍率会重建 framebuffer
    const next = resolutionForViewport(w, h)
    if (shouldUpdateResolution(this.app.renderer.resolution, next)) {
      this.app.renderer.resolution = next
    }
    this.app.renderer.resize(w, h)
  }

  /** 画布尺寸（等于视口尺寸，铺满整屏），拖拽层用它换算比例 */
  viewport(): { width: number; height: number } {
    return { width: this.width, height: this.height }
  }

  /**
   * 模型实际画出来的拖拽偏移（已含可见性约束）
   *
   * 名字标签是 DOM，位置由槽位加偏移算出，必须用这个值；模型贴边被夹住时原始偏移还在涨
   */
  dragOf(sid: string): DragOffset | null {
    const loaded = this.models.get(sid)
    if (!loaded || !(loaded.boxW > 0) || !(loaded.boxH > 0)) return null
    return {
      x: (loaded.px - loaded.baseX) / this.width,
      y: (loaded.py - loaded.baseY) / this.height,
    }
  }

  /**
   * 把一次拖拽偏移收进合法范围。
   *
   * 位置是本机偏好，不再按包围盒夹回可见区（用户可以把角色拖到完全看不见的
   * 地方），所以这里只剩「防手滑」的比例上限。
   */
  clampOffset(x: number, y: number): DragOffset {
    return clampDragOffset(x, y)
  }

  /** 重试某个成员的角色加载（用户点「重新加载」，或页面重新可见时自动调用）。 */
  retry(sid: string): boolean {
    if (this.destroyed || !sid) return false
    const url = this.lastUrl.get(sid)
    if (!url) return false
    if (this.models.has(sid) || this.loading.has(sid)) return false
    // 失败缓存是为了不在 60 秒内反复拉一个挂掉的地址，用户主动重试时要清掉，否则点了没反应
    for (const key of [...this.failed.keys()]) {
      if (key.startsWith(`${sid}|`)) this.failed.delete(key)
    }
    this.queue = this.queue.filter((item) => item.sid !== sid)
    this.sync(sid, url)
    return true
  }

  /** 重试所有失败过的地址（页面重新可见时用），返回真正排进队列的数量 */
  retryFailed(): number {
    if (this.destroyed) return 0
    let count = 0
    for (const [sid, url] of [...this.lastUrl]) {
      if (!this.failed.has(`${sid}|${url}`)) continue
      if (this.retry(sid)) count += 1
    }
    return count
  }

  /** 声明一个模型，同一 sid 换模型会替换，同一个模型不重复加载 */
  sync(sid: string, url: string): void {
    if (this.destroyed) return
    this.lastUrl.set(sid, url)
    const loaded = this.models.get(sid)
    if (loaded) {
      if (loaded.url === url) return
      this.remove(sid)
    }
    if (this.loading.has(sid)) return
    // 失败过的地址短时间内不再重试，避免 8 个人同时拉一个挂掉的 URL
    const failedAt = this.failed.get(`${sid}|${url}`)
    if (failedAt && Date.now() - failedAt < 60_000) return
    if (this.queue.some((item) => item.sid === sid && item.url === url)) return
    this.queue.push({ sid, url })
    this.notifyLoading(sid, true)
    this.pump()
  }

  remove(sid: string): void {
    this.queue = this.queue.filter((item) => item.sid !== sid)
    this.notifyLoading(sid, false)
    this.renderErrorAt.delete(sid)
    const loaded = this.models.get(sid)
    if (!loaded) return
    this.models.delete(sid)
    this.root.removeChild(loaded.model)
    this.disposeModel(loaded.model, true)
  }

  /** 单只模型的渲染异常，控制台每 5 秒最多刷一条 */
  private reportRenderError(sid: string, error: unknown): void {
    const now = Date.now()
    if (now - (this.renderErrorAt.get(sid) ?? 0) < 5000) return
    this.renderErrorAt.set(sid, now)
    console.warn(`[live2d] 模型渲染失败（本帧已跳过）: ${sid}`, error)
  }

  /**
   * 销毁一个模型实例，贴图按引用计数释放
   *
   * 不能直接 destroy({ texture: true })：贴图跨模型共享，会连别人的一起销毁
   * registered 表示这份模型走过 retainTextures，超时后迟到的那一份没有，其贴图所有权可能在别人手里
   */
  private disposeModel(model: Live2DModelInstance, registered: boolean): void {
    // destroy 会清空实例自己的 textures 数组，引用要先取出来
    const textures = (model.textures ?? []).slice()
    model.destroy({ children: true })
    // 计数与是否释放的判定在 core/texture-refs，这里只执行结果
    const free = releaseTextureRefs(this.textureRefs, textures, registered)
    for (const texture of free) this.destroyTexture(texture)
  }

  /** 登记一次使用，与 disposeModel 里的释放配对 */
  private retainTextures(model: Live2DModelInstance): void {
    retainTextureRefs(this.textureRefs, model.textures ?? [])
  }

  /**
   * 释放一张贴图
   *
   * 走 Assets.unload 而不是 texture.destroy：前者会清掉 Loader 的 promiseCache 与全局 Cache
   * 后者会让 Pixi 刷一串 managed by Assets 警告，并在缓存里留下已销毁的对象
   */
  private destroyTexture(texture: Texture): void {
    const url = texture.label
    if (url) {
      void Assets.unload(url).catch(() => {
        if (!texture.destroyed) texture.destroy(true)
      })
      return
    }
    if (!texture.destroyed) texture.destroy(true)
  }

  /** 加载态只通告变化，宿主不必为同一个人重复排队而重渲染 */
  private notifyLoading(sid: string, loading: boolean): void {
    if (loading === this.announcedLoading.has(sid)) return
    if (loading) this.announcedLoading.add(sid)
    else this.announcedLoading.delete(sid)
    this.onLoadingChange?.(sid, loading)
  }

  /**
   * 这个成员此刻该用的大小
   *
   * 自己的来自 store，别人的来自本机偏好（core/peer-scale，按显示名记账），名册里的 peer.scale 已不用
   * 没调过的人一律 1，即模型的原始比例
   */
  private scaleOf(entry: SceneEntry): number {
    if (entry.peer.sid === this.localSid) return this.selfScale
    return peerScaleOf(entry.peer.name, entry.peer.sid) ?? 1
  }

  /**
   * 播放某个成员模型的表情
   *
   * 用下标而不是表情名：各端解析顺序相同，而导出时表情名常是空串或重名
   * 模型还没加载完就丢弃，表情是瞬时动作，补播反而更怪
   */
  playExpression(sid: string, index: number): void {
    if (this.destroyed) return
    const loaded = this.models.get(sid)
    if (!loaded || !Number.isInteger(index) || index < 0) return
    void loaded.model.expression(index).catch(() => {
      // 模型没有这个下标的表情，或正被动作覆盖，静默忽略
    })
  }

  /**
   * 播放某个成员模型的动作
   *
   * 必须用 FORCE 优先级：引擎在 priority <= currentPriority 时拒绝启动，而所有同步动作同优先级，NORMAL 会让第二次同步被丢弃
   * 组名或下标不可用时 motion() resolve 成 false，静默失败
   */
  playMotion(sid: string, group: string, index: number): void {
    if (this.destroyed) return
    const loaded = this.models.get(sid)
    if (!loaded || !group) return
    if (!Number.isInteger(index) || index < 0) return
    // 本人的模型是动作源头，收到的是自己的回声，本地已在播，再 start 会让动作跳回第一帧
    if (sid === this.localSid) return
    // 已经在播同一个动作就别重来，服务端不去重，重复 start 会跳到第一帧
    // 不能按上一条收到的动作去重：同一个动作播完再播一次是正常的（只有一个 idle 的模型就这样循环）
    const state = (loaded.model.internalModel as unknown as InternalModelLike)
      .motionManager?.state
    if (state?.currentGroup === group && state.currentIndex === index) return
    void loaded.model.motion(group, index, MOTION_PRIORITY_FORCE).catch(() => {
      // 模型没有这个动作组或下标，忽略
    })
  }

  /**
   * 戳一下某个角色：本地抖一下，再播一个该模型真的有的动作
   *
   * 抖动与模型无关，动作组要看导出，按 tap → flick → 任意非待机组挑（见 core/motion-pick）
   */
  poke(sid: string): void {
    if (this.destroyed) return
    const loaded = this.models.get(sid)
    if (!loaded) return
    loaded.pokeAt = Date.now()
    // 绕过 playMotion 的本人模型不重播判定，被戳的人自己也要看到反应
    const group = pickPokeGroup(this.motionDefinitions(loaded))
    if (!group) return
    void loaded.model.motion(group, 0, MOTION_PRIORITY_FORCE).catch(() => {
      // 动作数据缺失时静默，抖动已足够表达被戳到
    })
  }

  /**
   * 本地触发一个动作（右键菜单里的动作按钮）
   *
   * 只在本机播，广播交给 pollLocalMotion，那条路本来就把本人动作变化上报给房间
   * 清掉 motionKey 是为了让同一个动作再点一次也被认成变化
   */
  playLocalMotion(group: string, index: number): void {
    if (this.destroyed) return
    const loaded = this.models.get(this.localSid)
    if (!loaded || !group) return
    if (!Number.isInteger(index) || index < 0) return
    loaded.motionKey = ''
    void loaded.model.motion(group, index, MOTION_PRIORITY_FORCE).catch(() => {
      // 模型没这个组或下标时静默，面板清单来自 model3.json，理论上不会错
    })
  }

  /** 模型的动作组，引擎还没解析出来时返回 undefined */
  private motionDefinitions(
    loaded: LoadedModel
  ): Record<string, unknown> | undefined {
    return (loaded.model.internalModel as unknown as InternalModelLike)
      .motionManager?.definitions
  }

  /**
   * 光标下是哪个角色（右键菜单用），返回 null 表示点在空白处
   *
   * canvas 是 pointer-events: none（否则房间拖拽、双击全屏、视频控件全被吃掉），命中只能由渲染器算
   * 包围盒来自 drawable，含透明边距，判定比贴图略宽松
   */
  pick(clientX: number, clientY: number): string | null {
    if (this.destroyed) return null
    // 与 update() 用同一个裁剪口径，否则会出现标签在这、模型在那
    const visible = pickVisiblePeers(
      listEntries(),
      this.localSid,
      LIVE2D_MAX_RENDERED,
      (e) => e.peer.sid
    )
    // 反向遍历：后画的在上层，重叠区应命中眼睛看到的那个
    for (let i = visible.length - 1; i >= 0; i -= 1) {
      const sid = visible[i].peer.sid
      const box = this.boundsOf(sid)
      if (!box) continue
      if (
        clientX >= box.x &&
        clientX <= box.x + box.width &&
        clientY >= box.y &&
        clientY <= box.y + box.height
      ) {
        return sid
      }
    }
    return null
  }

  /**
   * 某个模型当前的包围盒（canvas 坐标等于视口坐标）
   *
   * 拖拽模式用它画虚线框，也用它判断点到的到底是不是自己；pick 只返回最上层那一个
   */
  boundsOf(sid: string): {
    x: number
    y: number
    width: number
    height: number
  } | null {
    if (this.destroyed) return null
    const loaded = this.models.get(sid)
    if (!loaded || !loaded.model.visible) return null
    const box = loaded.model.getBounds()
    if (!(box.width > 0) || !(box.height > 0)) return null
    return { x: box.x, y: box.y, width: box.width, height: box.height }
  }

  /** 同步移除场景里已经不存在的模型 */
  prune(alive: Set<string>): void {
    for (const sid of [...this.models.keys()]) {
      if (!alive.has(sid)) this.remove(sid)
    }
    // 离场的人不必留着上次拉的地址，那是为了重试
    for (const sid of [...this.lastUrl.keys()]) {
      if (!alive.has(sid)) this.lastUrl.delete(sid)
    }
  }

  destroy(): void {
    if (this.destroyed) return
    this.destroyed = true
    this.queue = []
    // 逐个走 disposeModel 而不是 app.destroy：后者会连带销毁共享贴图并刷 Assets 警告，引用计数也会失效
    for (const sid of [...this.models.keys()]) this.remove(sid)
    this.textureRefs.clear()
    this.app.destroy(true)
  }

  private pump(): void {
    const MAX_IN_FLIGHT = 2
    while (
      !this.destroyed &&
      this.inFlight < MAX_IN_FLIGHT &&
      this.queue.length > 0
    ) {
      const next = this.queue.shift()
      if (!next) break
      if (this.models.has(next.sid)) continue
      this.inFlight += 1
      void this.load(next.sid, next.url).finally(() => {
        this.inFlight -= 1
        this.pump()
      })
    }
  }

  private async load(sid: string, url: string): Promise<void> {
    this.loading.add(sid)
    try {
      const pending = this.engine.Live2DModel.from(url, {
        // 关掉引擎自带的交互系统：它会在 canvas 上挂全局指针监听，把房间的拖拽与双击全屏全吃掉，注视由我们 focus()
        autoInteract: false,
        // 'single-auto' 在屏显尺度小于 0.5 时把 4096 贴图降采样再画，模型看着像被磨过一层
        // 'full' 只生成 mipmap 链做缩小采样的抗锯齿，不降纹理尺寸
        textureOptions: { lod: 'full' },
      })
      let model: Live2DModelInstance
      try {
        model = await withTimeout(pending, LIVE2D_LOAD_TIMEOUT_MS)
      } catch (err) {
        // 超时只是我们不等了，底层加载还在跑；等它落地就销毁，否则贴图与 WebGL 纹理全漏在显存里
        // 走 disposeModel：这一份的贴图可能正被别人用着（同 URL 共享）
        void pending
          .then((late) => this.disposeModel(late, false))
          .catch(() => {})
        throw err
      }
      if (this.destroyed) {
        this.disposeModel(model, false)
        return
      }
      model.anchor.set(0.5, 1)
      this.root.addChild(model)
      // 登记贴图使用，与 disposeModel 里的释放配对
      this.retainTextures(model)
      // 本地包围盒（未缩放），取一次就够
      const lb = model.getLocalBounds()
      const entry: LoadedModel = {
        model,
        url,
        baseScale: 0,
        params: null,
        motionKey: '',
        localW: lb.width > 0 ? lb.width : model.width,
        localH: lb.height > 0 ? lb.height : model.height,
        baseX: 0,
        baseY: 0,
        boxW: 0,
        boxH: 0,
        px: 0,
        py: 0,
        pokeAt: 0,
      }
      // 渲染异常不能冒到 pixi Ticker 上，否则下一帧永远排不上，整个场景定格
      guardModelRender(model as unknown as GuardableModel, (error) => {
        this.reportRenderError(sid, error)
      })
      this.applyMotionPolicy(sid, entry)
      this.bindFaceParams(sid, entry)
      this.models.set(sid, entry)
    } catch (err) {
      this.failed.set(`${sid}|${url}`, Date.now())
      const reason = err instanceof Error ? err.message : String(err)
      console.warn('[live2d] 模型加载失败', url, reason)
      this.onModelError?.(sid, reason)
    } finally {
      this.loading.delete(sid)
      this.notifyLoading(sid, false)
    }
  }

  /** 每帧：排位、平滑、focus、动作状态 */
  private update(): void {
    if (this.destroyed) return
    const entries = listEntries()
    // 自己一定在内：人一多按 ord 裁到前 6 个时，第 7 位的人会完全看不到自己
    const visible = pickVisiblePeers(
      entries,
      this.localSid,
      LIVE2D_MAX_RENDERED,
      (e) => e.peer.sid
    )
    const now = Date.now()
    const delta = this.app.ticker.deltaMS
    const alpha = alphaForDelta(0.25, delta)
    // 表情比视线跟手：说话是 100ms 级的变化，用视线的平滑系数会糊成慢动作
    const faceAlpha = alphaForDelta(0.5, delta)
    // 拖拽位置只在别人拖的时候需要平滑（本人拖的时候目标与当前一起写）
    const dragAlpha = alphaForDelta(0.35, delta)
    // 歪头比表情更慢，头部有物理惯性，跟得太紧会像抽搐
    const rollAlpha = alphaForDelta(0.22, delta)
    // 偏航俯仰在两者之间：主动转头要跟手，静止时要压住抖动
    const headAlpha = alphaForDelta(0.32, delta)

    for (let i = 0; i < visible.length; i += 1) {
      const entry = visible[i]
      const loaded = this.models.get(entry.peer.sid)
      if (!loaded) continue
      const { model } = loaded

      // 槽位按 ord 等距站开（各端一致），再叠加本机拖拽偏移
      entry.currentDragX = smooth(
        entry.currentDragX,
        entry.targetDragX,
        dragAlpha
      )
      entry.currentDragY = smooth(
        entry.currentDragY,
        entry.targetDragY,
        dragAlpha
      )
      const baseX = slotX(i, visible.length) * this.width
      const baseY = this.height

      // 模型刚 add 进来时 getLocalBounds() 可能为空，拿 0 算 scale 会画成原始尺寸，一屏装不下
      if (!(loaded.localW > 0) || !(loaded.localH > 0)) {
        const lb = model.getLocalBounds()
        const w0 = lb.width > 0 ? lb.width : model.width
        const h0 = lb.height > 0 ? lb.height : model.height
        if (w0 > 0) loaded.localW = w0
        if (h0 > 0) loaded.localH = h0
      }

      if (loaded.baseScale <= 0) {
        const targetH = this.height * LIVE2D_MODEL_HEIGHT_RATIO
        // 用本地高度算，不能用 model.height：后者已含当前 scale，窗口变化后重算会再乘一遍
        loaded.baseScale = loaded.localH > 0 ? targetH / loaded.localH : 1
      }
      // 6DOF 的前后用很小的缩放表达，再大就像整个角色在呼吸式缩放，不像头在动
      const headFresh = isHeadFresh(entry)
      const depthScale = headFresh
        ? 1 + (entry.currentDepth - 0.5) * 2 * LIVE2D_DEPTH_SCALE
        : 1
      const scale = loaded.baseScale * this.scaleOf(entry) * depthScale
      model.scale.set(scale)

      // 像素尺寸与锚点按当前缩放算：约束是包围盒至少留多少在画面里，用旧尺寸会失效
      const boxW = loaded.localW > 0 ? loaded.localW * scale : model.width
      const boxH = loaded.localH > 0 ? loaded.localH * scale : model.height
      loaded.baseX = baseX
      loaded.baseY = baseY
      loaded.boxW = boxW
      loaded.boxH = boxH

      // 位置完全由本机决定，不按包围盒夹回可见区，允许把角色整只拖出画面
      // 代价是拖出去后右键命不中，回位靠「角色设置 → 重置模型位置」
      // px 记的是不含抖动的锚点，名字标签跟着它
      // 6DOF 平移只画在模型上，不进 px/py，否则标签跟着飘会非常晕
      const anchorX = baseX + entry.currentDragX * this.width
      const anchorY = baseY + entry.currentDragY * this.height
      const parallaxX = headFresh
        ? (entry.currentOffX - 0.5) * 2 * boxW * LIVE2D_PARALLAX_X
        : 0
      const parallaxY = headFresh
        ? (entry.currentOffY - 0.5) * 2 * boxH * LIVE2D_PARALLAX_Y
        : 0
      model.x = anchorX + parallaxX + pokeWobble(loaded)
      model.y = anchorY + parallaxY
      loaded.px = anchorX
      loaded.py = anchorY

      this.advance(entry, alpha, now)
      entry.currentMouth = smooth(
        entry.currentMouth,
        entry.targetMouth,
        faceAlpha
      )
      entry.currentEyes = smooth(entry.currentEyes, entry.targetEyes, faceAlpha)
      entry.currentEyeLeft = smooth(
        entry.currentEyeLeft,
        entry.targetEyeLeft,
        faceAlpha
      )
      entry.currentEyeRight = smooth(
        entry.currentEyeRight,
        entry.targetEyeRight,
        faceAlpha
      )
      // 语音嘴型单独平滑：不跟动捕那组一起被接管，但要和嘴一样连续，否则 15Hz 的响度会变成一开一合
      entry.currentVoiceMouth = smooth(
        entry.currentVoiceMouth,
        entry.targetVoiceMouth,
        faceAlpha
      )
      entry.currentForm = smooth(entry.currentForm, entry.targetForm, faceAlpha)
      entry.currentBrow = smooth(entry.currentBrow, entry.targetBrow, faceAlpha)
      // 歪头是慢动作，颈椎有惯性，用更慢的系数才自然
      entry.currentRoll = smooth(entry.currentRoll, entry.targetRoll, rollAlpha)
      // 3D 头部稍快：偏航俯仰是主动动作，跟手比稳重要
      entry.currentHeadX = smooth(
        entry.currentHeadX,
        entry.targetHeadX,
        headAlpha
      )
      entry.currentHeadY = smooth(
        entry.currentHeadY,
        entry.targetHeadY,
        headAlpha
      )
      // 平移视差跟着头走，用同一个系数，避免头转了影子没跟上
      entry.currentOffX = smooth(entry.currentOffX, entry.targetOffX, headAlpha)
      entry.currentOffY = smooth(entry.currentOffY, entry.targetOffY, headAlpha)
      entry.currentDepth = smooth(
        entry.currentDepth,
        entry.targetDepth,
        headAlpha
      )
      // 眼球最快，扫视是 30~80ms 级，与表情同档
      entry.currentGazeX = smooth(
        entry.currentGazeX,
        entry.targetGazeX,
        faceAlpha
      )
      entry.currentGazeY = smooth(
        entry.currentGazeY,
        entry.targetGazeY,
        faceAlpha
      )
      // focus 用画布坐标：canvas 铺满视口，归一化乘画布尺寸即可
      model.focus(entry.currentX * this.width, entry.currentY * this.height)

      // 本人的模型是动作源头，换了动作就广播出去
      if (entry.peer.sid === this.localSid) this.pollLocalMotion(loaded)
    }

    // 超出渲染上限的模型先隐藏，保留已加载状态，人数降下来立刻回来
    const visibleIds = new Set(visible.map((e) => e.peer.sid))
    for (const [sid, loaded] of this.models) {
      loaded.model.visible = visibleIds.has(sid)
    }
  }

  /**
   * 把嘴型、睁眼、表情细节接到 Cubism 参数上
   *
   * 时机是关键：beforeModelUpdate 在动作、眨眼、呼吸都写完之后、coreModel.update() 之前触发，这时写才是最终值
   * 只在数据新鲜时接管（见 LIVE2D_FACE_TTL_MS），否则参数还给引擎自己的眨眼与表情
   * 绑定期按候选名找参数并读模型行程，写入时一律交给 unitToParam / signedToParam 换算
   */
  private bindFaceParams(sid: string, loaded: LoadedModel): void {
    const im = loaded.model.internalModel as unknown as InternalModelLike
    if (!im || typeof im.getIdSafe !== 'function') return
    const core = im.coreModel
    if (!core || typeof core.setParameterValueById !== 'function') return

    const bindings = {} as FaceParamBindings
    for (const slot of FACE_PARAM_SLOTS) {
      bindings[slot] = resolveFaceParam(im, core, slot)
    }
    loaded.params = bindings

    loaded.model.internalModel.on('beforeModelUpdate', () => {
      const entry = getEntry(sid)
      if (!entry) return
      // 两条通路共用嘴这个参数，但不能互相顶替：动捕新鲜时整脸接管，只有语音新鲜时只写嘴
      // 只按 faceAt 判定的话，语音会让模型在整段说话里都不眨眼
      const faceFresh = isFaceFresh(entry)
      const voiceFresh = isVoiceFresh(entry)
      if (!faceFresh && !voiceFresh) return
      setUnitParam(
        core,
        bindings.mouth,
        faceFresh ? entry.currentMouth : entry.currentVoiceMouth
      )
      if (!faceFresh) return
      // 左右眼分开写，wink 才能真的只闭一只；老服务端只给平均值时两个目标值相同
      setUnitParam(core, bindings.eyeL, entry.currentEyeLeft)
      setUnitParam(core, bindings.eyeR, entry.currentEyeRight)
      // 协议里是 0~1 编码，Cubism 的嘴形与眉毛是 -1~1，中位 0
      setSignedParam(core, bindings.mouthForm, (entry.currentForm - 0.5) * 2)
      const brow = (entry.currentBrow - 0.5) * 2
      setSignedParam(core, bindings.browL, brow)
      setSignedParam(core, bindings.browR, brow)
      // 滚转：0~1 转 -1~1，roll 正值是画面里顺时针（被拍者向左歪），与 ParamAngleZ 正值同向
      setSignedParam(core, bindings.angleZ, (entry.currentRoll - 0.5) * 2)
      // 偏航俯仰只在真的收到过 3D 数据时写，否则交给引擎的 focus 按注视点带动头部
      // 无条件写 0 会把头钉死在正前方，看着像头不会动
      if (isHeadFresh(entry)) {
        setSignedParam(core, bindings.angleX, (entry.currentHeadX - 0.5) * 2)
        setSignedParam(core, bindings.angleY, (entry.currentHeadY - 0.5) * 2)
      }
      // 眼球同理：没有虹膜数据的成员，眼球仍由 focus 驱动
      if (isEyeFresh(entry)) {
        setSignedParam(core, bindings.eyeBallX, (entry.currentGazeX - 0.5) * 2)
        // 协议里 gazeY 已经翻成向上为正，与 ParamEyeBallY 同向
        setSignedParam(core, bindings.eyeBallY, (entry.currentGazeY - 0.5) * 2)
      }
    })
  }

  /**
   * 分配「谁自己挑 idle 动作」。
   *
   * 本人的模型保留引擎的行为（自然的待机），换动作时广播给房间；
   * 别人的模型一律关掉自动挑动作，等 live2d-action 下发——否则每个人各挑各的，
   * 同一幕里两个人做的是不同动作。
   *
   * 引擎每帧检查这段逻辑且没有开关，直接覆盖它；覆盖可还原，换 sid 时还回去
   */
  private applyMotionPolicy(sid: string, loaded: LoadedModel): void {
    const state = (loaded.model.internalModel as unknown as InternalModelLike)
      .motionManager?.state
    if (!state) return
    if (sid === this.localSid) {
      if (loaded.originalIdleRequest) {
        state.shouldRequestIdleMotion = loaded.originalIdleRequest
        loaded.originalIdleRequest = undefined
      }
      return
    }
    if (loaded.originalIdleRequest) return
    const original = state.shouldRequestIdleMotion
    loaded.originalIdleRequest = original ? original.bind(state) : () => true
    state.shouldRequestIdleMotion = () => false
  }

  /** 发现本人的动作变了就上报（只在真的切换时触发，空档不算）。 */
  private pollLocalMotion(loaded: LoadedModel): void {
    const state = (loaded.model.internalModel as unknown as InternalModelLike)
      .motionManager?.state
    const group = state?.currentGroup
    if (!group) {
      // 动作之间的空档：清掉 key，下一次从头的同一个动作也要重新广播
      loaded.motionKey = ''
      return
    }
    const index = Number(state?.currentIndex ?? 0)
    const key = `${group}#${index}`
    if (key === loaded.motionKey) return
    loaded.motionKey = key
    this.onLocalMotion?.(group, index)
  }

  /** 空闲时做一点轻摆，避免「没人动鼠标时像一张贴图」。 */
  private advance(entry: SceneEntry, alpha: number, now: number): void {
    let targetX = entry.targetX
    let targetY = entry.targetY
    if (now - entry.lastActiveAt > LIVE2D_IDLE_MS) {
      const t = now / 1000
      targetX = 0.5 + Math.sin(t * 0.6) * 0.12
      targetY = 0.5 + Math.cos(t * 0.45) * 0.06
    }
    entry.currentX = smooth(entry.currentX, targetX, alpha)
    entry.currentY = smooth(entry.currentY, targetY, alpha)
  }
}

/** 引擎的动作优先级：3 = FORCE（能打断同优先级的动作，见 playMotion 的说明）。 */
const MOTION_PRIORITY_FORCE = 3

/** 面部数据是否还新鲜（超过 TTL 就认为对方不再动捕）。 */
function isFaceFresh(entry: SceneEntry): boolean {
  return entry.faceAt > 0 && Date.now() - entry.faceAt < LIVE2D_FACE_TTL_MS
}

/** 语音嘴型的有效期与动捕同一把尺：都是 15Hz 上报 + 短 TTL 释放。 */
function isVoiceFresh(entry: SceneEntry): boolean {
  return entry.voiceAt > 0 && Date.now() - entry.voiceAt < LIVE2D_FACE_TTL_MS
}

/**
 * 3D 头部数据是否新鲜。
 *
 * 老客户端（或本端关掉了 3D）永远不带这两项，headAt 一直是 0——此时渲染器
 * 必须**放弃**写 ParamAngleX/Y，让引擎的 focus() 继续按注视点带动头部。
 */
function isHeadFresh(entry: SceneEntry): boolean {
  return entry.headAt > 0 && Date.now() - entry.headAt < LIVE2D_FACE_TTL_MS
}

/** 眼球数据是否新鲜（没有虹膜 / 关掉眼球跟随时为 false）。 */
function isEyeFresh(entry: SceneEntry): boolean {
  return entry.eyeAt > 0 && Date.now() - entry.eyeAt < LIVE2D_FACE_TTL_MS
}

/** 开合程度 0~1 → 参数值（模型没有这个参数时静默跳过）。 */
function setUnitParam(
  core: InternalModelLike['coreModel'],
  binding: ParamBinding | null,
  value: number
): void {
  if (!binding) return
  core.setParameterValueById(binding.id, unitToParam(binding, value))
}

/** 有符号量 -1~1 → 参数值（同上）。 */
function setSignedParam(
  core: InternalModelLike['coreModel'],
  binding: ParamBinding | null,
  value: number
): void {
  if (!binding) return
  core.setParameterValueById(binding.id, signedToParam(binding, value))
}

/**
 * 被戳时的一小段横向抖动（像素）。
 *
 * 两个来回 + 平方衰减：收尾时 sin 回到 0，不会"停在一半的偏移上"；平方衰减
 * 让它像弹簧而不是摆锤。幅度按模型宽度缩放——大模型抖 10px 看不出来，
 * 小模型抖 10px 像抽搐。
 *
 * 只改 x 不改 y：半身像的锚点在脚底，纵向位移会看起来像在"踮脚跳"，
 * 比横向更容易被误读成加载异常。
 */
function pokeWobble(loaded: LoadedModel): number {
  if (!loaded.pokeAt) return 0
  const elapsed = Date.now() - loaded.pokeAt
  if (elapsed < 0 || elapsed >= LIVE2D_POKE_MS) return 0
  const t = elapsed / LIVE2D_POKE_MS
  const decay = (1 - t) ** 2
  const width = loaded.boxW > 0 ? loaded.boxW : 160
  const scale = Math.min(1.6, Math.max(0.6, width / 160))
  return Math.sin(t * Math.PI * 4) * 10 * decay * scale
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(translate('加载超时'))), ms)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (err) => {
        clearTimeout(timer)
        reject(err)
      }
    )
  })
}
