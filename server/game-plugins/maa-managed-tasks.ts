import type { Input } from '../ui.ts'

type Value = boolean | number | string
type Field = {
  key: string
  label: string
  kind: 'boolean' | 'number' | 'text' | 'select'
  value: Value
  min?: number
  max?: number
  options?: { label: string; value: string | number }[]
}
type FieldSpec = Field & { legacyValue?: Value }
type TaskKey = 'StartUp' | 'Fight' | 'Infrast' | 'Recruit' | 'Mall' | 'Award'
type Settings = Partial<Record<TaskKey, Record<string, Value>>>
type TaskSpec = { key: TaskKey; label: string; fields: FieldSpec[] }
type TaskRow = { key: TaskKey; label: string; fields: Field[]; note?: string }
type LegacyRow = { view: TaskRow; spec: TaskSpec; index?: number; entry?: Input }

const enable: FieldSpec = { key: 'enable', label: '启用任务', kind: 'boolean', value: false, legacyValue: true }
const client: FieldSpec = {
  key: 'client_type', label: '游戏服务器', kind: 'select', value: 'Official', options: [
    { label: '官服', value: 'Official' },
    { label: 'B 服', value: 'Bilibili' },
    { label: '繁中服', value: 'txwy' },
    { label: '国际服（英语）', value: 'YoStarEN' },
    { label: '日服', value: 'YoStarJP' },
    { label: '韩服', value: 'YoStarKR' },
  ],
}
const stageField: FieldSpec = { key: 'stage', label: '关卡（留空使用当前或上次关卡）', kind: 'text', value: '' }
const medicineField: FieldSpec = { key: 'medicine', label: '理智药上限', kind: 'number', value: 0, min: 0, max: 9999 }
const seriesField: FieldSpec = { key: 'series', label: '连战倍率（−1 保持，0 自动）', kind: 'number', value: 1, min: -1, max: 10 }
const taskSpecs: TaskSpec[] = [
  { key: 'StartUp', label: '开始唤醒', fields: [enable, client,
    { key: 'start_game_enabled', label: '自动启动游戏', kind: 'boolean', value: true, legacyValue: false },
  ] },
  { key: 'Fight', label: '理智作战', fields: [enable, stageField, medicineField, seriesField,
    { key: 'times', label: '作战次数上限', kind: 'number', value: 1, legacyValue: 2147483647, min: 0, max: 2147483647 },
  ] },
  { key: 'Infrast', label: '基建换班', fields: [enable,
    { key: 'mode', label: '换班模式', kind: 'select', value: 0, options: [
      { label: '普通换班', value: 0 }, { label: '一键轮换', value: 20000 },
    ] },
    { key: 'drones', label: '无人机用途', kind: 'select', value: '_NotUse', options: [
      { label: '不使用', value: '_NotUse' }, { label: '龙门币', value: 'Money' },
      { label: '合成玉', value: 'SyntheticJade' }, { label: '作战记录', value: 'CombatRecord' },
      { label: '赤金', value: 'PureGold' }, { label: '源石碎片', value: 'OriginStone' }, { label: '芯片', value: 'Chip' },
    ] },
    { key: 'dorm_trust_enabled', label: '宿舍补充信赖未满干员', kind: 'boolean', value: false },
  ] },
  { key: 'Recruit', label: '公开招募', fields: [enable,
    { key: 'times', label: '招募次数（0 仅识别）', kind: 'number', value: 1, legacyValue: 0, min: 0, max: 9999 },
    { key: 'refresh', label: '刷新三星标签', kind: 'boolean', value: false },
  ] },
  { key: 'Mall', label: '信用收支', fields: [enable,
    { key: 'visit_friends', label: '访问好友基建', kind: 'boolean', value: true },
    { key: 'shopping', label: '使用信用购买商品', kind: 'boolean', value: false, legacyValue: true },
    { key: 'credit_fight', label: '借助战完成一次信用关卡', kind: 'boolean', value: false },
  ] },
  { key: 'Award', label: '领取奖励', fields: [enable,
    { key: 'award', label: '领取每日和每周任务奖励', kind: 'boolean', value: true },
    { key: 'mail', label: '领取邮件奖励', kind: 'boolean', value: false },
    { key: 'recruit', label: '领取限时卡池每日免费单抽', kind: 'boolean', value: false },
  ] },
]

function object(value: unknown): Input | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Input : undefined
}

function valid(field: Field, value: unknown): value is Value {
  switch (field.kind) {
    case 'boolean': return typeof value === 'boolean'
    case 'text': return typeof value === 'string' && value.length <= 128 && !/[\u0000-\u001f\u007f]/u.test(value)
    case 'select': return field.options!.some(option => option.value === value)
    case 'number':
      return typeof value === 'number' && Number.isInteger(value) && value >= field.min! && value <= field.max!
  }
}

function readSettings(raw: unknown): Settings {
  if (raw === undefined) return {}
  const formatError = 'MAA 任务配置格式无效'
  if (typeof raw !== 'string' || raw.length > 16 * 1024) throw new Error(formatError)
  let parsed: unknown
  try { parsed = JSON.parse(raw) }
  catch { throw new Error(formatError) }
  const data = object(parsed)
  if (!data) throw new Error(formatError)
  const result: Settings = {}
  for (const [key, rawParams] of Object.entries(data)) {
    const spec = taskSpecs.find(task => task.key === key)
    const params = object(rawParams)
    if (!spec || !params) throw new Error(formatError)
    const values: Record<string, Value> = {}
    for (const [param, value] of Object.entries(params)) {
      const field = spec.fields.find(option => option.key === param)
      if (!field || !valid(field, value)) throw new Error(`「${spec.label}」包含无效的任务参数`)
      values[param] = value
    }
    if (Object.keys(values).length) result[spec.key] = values
  }
  return result
}

export function normalizeManagedMaaSettings(settings: unknown): string {
  return JSON.stringify(readSettings(settings))
}

export function readHostedMaaSettings(settings: unknown): string {
  const { StartUp, ...business } = readSettings(settings)
  return JSON.stringify(business)
}

export function mergeHostedMaaSettings(settings: unknown, previous: unknown): string {
  const business = readSettings(settings)
  if (business.StartUp) throw new Error('开始唤醒设置由管理员维护')
  const { StartUp } = readSettings(previous)
  return JSON.stringify({ ...(StartUp ? { StartUp } : {}), ...business })
}

function legacyNumber(value: unknown): unknown {
  return typeof value === 'string' && /^-?\d+$/u.test(value) ? Number(value) : value
}

export function migrateLegacyMaaSettings(raw: unknown): string | undefined {
  const source = object(raw)
  const info = object(source?.Info) ?? {}
  const task = object(source?.Task) ?? {}
  const stage = object(source?.Stage) ?? {}
  const settings: Settings = {}
  if (valid(client, info.Server)) settings.StartUp = { client_type: info.Server }

  if (info.IfQuickConfig !== false) {
    if (typeof task.IfStartUp === 'boolean') {
      settings.StartUp = { ...settings.StartUp, start_game_enabled: task.IfStartUp }
    }
    for (const key of ['Recruit', 'Mall', 'Award'] as const) {
      const enabled = task[`If${key}`]
      if (typeof enabled === 'boolean') settings[key] = { enable: enabled }
    }
    const infrastMode = task.InfrastMode ?? info.InfrastMode
    if (task.IfInfrast === false || (task.IfInfrast === true && infrastMode !== 'Custom')) {
      settings.Infrast = { enable: task.IfInfrast }
    }
    if (infrastMode === 'Normal' || infrastMode === 'Rotation') {
      settings.Infrast = { ...settings.Infrast, mode: infrastMode === 'Normal' ? 0 : 20000 }
    }
    const stageMode = stage.StageMode ?? info.StageMode ?? info.PlanMode ?? info.SanityMode
    const fight: NonNullable<Settings['Fight']> = {}
    if (stageMode === undefined || stageMode === 'Fixed') {
      const rawStage = stage.Stage ?? info.Stage
      const primary = typeof rawStage === 'string' ? rawStage.trim() : rawStage
      const medicine = legacyNumber(stage.MedicineNumb ?? info.MedicineNumb)
      const series = legacyNumber(stage.SeriesNumb ?? info.SeriesNumb)
      if (valid(stageField, primary) && primary && primary !== '-') fight.stage = primary
      if (valid(medicineField, medicine)) fight.medicine = medicine
      if (valid(seriesField, series)) fight.series = series
    }
    // Do not turn a missing stage or unresolved plan into a run of the last played stage.
    if (task.IfFight === false || (task.IfFight === true && fight.stage !== undefined)) fight.enable = task.IfFight
    if (Object.keys(fight).length) settings.Fight = fight
  }
  return Object.keys(settings).length ? JSON.stringify(settings) : undefined
}

function withValue({ legacyValue: _legacyValue, ...field }: FieldSpec, value: Value): Field {
  return { ...field, value }
}

function entries(input: Input): unknown[] {
  if (!Array.isArray(input.tasks)) throw new Error('MAA 任务配置缺少任务列表')
  return input.tasks
}

function legacyRows(base: Input): LegacyRow[] {
  const tasks = entries(base)
  return taskSpecs.map(spec => {
    const view: TaskRow = { key: spec.key, label: spec.label, fields: [] }
    const row: LegacyRow = { view, spec }
    const found = tasks.flatMap((item, index) => {
      const entry = object(item)
      return entry?.type === spec.key ? [{ entry, index }] : []
    })
    if (found.length > 1) {
      view.note = '原配置中有多条同类任务，沿用原设置。'
      return row
    }
    if (spec.key === 'StartUp' && Object.hasOwn(base, 'startup')) {
      view.note = '开始唤醒由原配置的启动设置控制。'
      return row
    }
    const { entry, index } = found[0] ?? {}
    const params = entry?.params === undefined ? {} : object(entry.params)
    if (!params || entry?.condition !== undefined || entry?.variants !== undefined &&
      (!Array.isArray(entry.variants) || entry.variants.length > 0)) {
      view.note = '原任务使用条件、变体或动态设置，沿用原设置。'
      return row
    }
    for (const field of spec.fields) {
      // The existing document and resource configuration select the client.
      if (field === client) continue
      if (spec.key === 'Infrast' && params.mode === 10000 && ['mode', 'drones'].includes(field.key)) {
        view.note = '原任务的自定义排班模式和无人机设置保持原样。'
        continue
      }
      const value = Object.hasOwn(params, field.key) ? params[field.key] : entry ? field.legacyValue ?? field.value : field.value
      if (valid(field, value)) view.fields.push(withValue(field, value))
      else view.note = '部分参数沿用原任务设置。'
    }
    return { ...row, entry, index }
  })
}

export function describeManagedMaaTasks(settings?: unknown, base?: Input): { tasks: TaskRow[] } {
  const stored = readSettings(settings)
  if (base) return { tasks: legacyRows(base).map(({ view }) => ({
    ...view, fields: view.fields.map(field => ({ ...field, value: stored[view.key]?.[field.key] ?? field.value })),
  })) }
  return { tasks: taskSpecs.map(spec => ({
    key: spec.key, label: spec.label,
    fields: spec.fields.filter(field => spec.key !== 'StartUp' || field !== enable)
      .map(field => withValue(field, stored[spec.key]?.[field.key] ?? field.value)),
  })) }
}

function newTask(spec: TaskSpec, patch: Settings[TaskKey], clientType?: Value) {
  const params: Input = { ...Object.fromEntries(spec.fields.map(field => [field.key, field.value])), ...patch }
  switch (spec.key) {
    case 'StartUp':
      params.enable = true
      if (clientType !== undefined) params.client_type = clientType
      else delete params.client_type
      break
    case 'Fight':
      params.stone = 0
      break
    case 'Infrast':
      params.facility = ['Mfg', 'Trade', 'Power', 'Control', 'Reception', 'Office', 'Dorm']
      break
    case 'Recruit':
      params.select = [4, 5]
      params.confirm = params.times === 0 ? [] : [3, 4]
      params.expedite = false
      params.set_time = false
      break
    case 'Mall':
      params.force_shopping_if_credit_full = false
      break
  }
  return { type: spec.key, params }
}

export function compileManagedMaaTasks(settings?: unknown, base?: Input): Input {
  const stored = readSettings(settings)
  if (!base) {
    if (stored.StartUp?.enable === false) throw new Error('MAA 任务需要先唤醒游戏')
    const clientType = stored.StartUp?.client_type ?? client.value
    return {
      client_type: clientType,
      tasks: taskSpecs.filter(spec => spec.key === 'StartUp' || stored[spec.key]?.enable === true)
        .map(spec => newTask(spec, stored[spec.key], clientType)),
    }
  }

  const tasks = [...entries(base)]
  // Without a document-wide client type, let maa-cli evaluate the existing tasks before picking one.
  const clientType = valid(client, base.client_type) ? base.client_type : undefined
  let startup: ReturnType<typeof newTask> | undefined
  for (const { view, spec, entry, index } of legacyRows(base)) {
    const patch = stored[spec.key]
    if (!patch) continue
    if (Object.keys(patch).some(key => !view.fields.some(field => field.key === key))) {
      throw new Error(`「${spec.label}」的覆盖项与原任务设置冲突，请清除覆盖后重试`)
    }
    if (entry && index !== undefined) {
      tasks[index] = { ...entry, params: { ...object(entry.params), ...patch } }
    } else if (patch.enable === true) {
      const task = newTask(spec, patch, clientType)
      if (spec.key === 'StartUp') startup = task
      else tasks.push(task)
    }
  }
  return { ...base, tasks: startup ? [startup, ...tasks] : tasks }
}
