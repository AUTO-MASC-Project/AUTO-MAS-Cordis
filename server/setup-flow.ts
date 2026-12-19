import { text } from './features.ts'
import type { SetupCoordinator } from './setup.ts'
import type { MasDatabase } from './database.ts'
import type { Input } from './ui.ts'

export type SetupHost = {
  installation: Pick<SetupCoordinator, 'status' | 'defaultYaml' | 'preview' | 'apply' | 'cancel'>
  agreement: string
  canRestart(): boolean
  restart(): boolean
  beforeStart(): void
  finish(): Promise<void>
}

type MigrationInput = { root: string; includeHistory: boolean }
type SetupFlowOptions = Pick<SetupHost, 'agreement' | 'installation' | 'finish'> & {
  database: MasDatabase
  setAppearance(input: Input): void | Promise<void>
  migrationPreview(input: MigrationInput): unknown
  migrationImport(input: MigrationInput & { confirmed: true }): unknown
}

type Step = { id: string; title: string; complete(input: Input): void | Promise<void> }

const collection = 'initialization'
const marker = 'wizard'
const migrationCounts = ['scripts', 'accounts', 'queues', 'plans', 'emulators', 'games', 'history']

function migrationInput(input: Input): MigrationInput {
  return { root: text(input, 'root', '旧 MAS 安装目录'), includeHistory: input.includeHistory === true }
}

export class SetupFlow {
  private readonly options: SetupFlowOptions
  private readonly steps: Step[]
  private readonly completed: Set<string>
  private advancing = false
  private initialized = false
  private previewedMigration?: MigrationInput

  /** Restores the completed steps saved by an earlier run. */
  static async load(options: SetupFlowOptions) {
    const saved = (await options.database.get(collection, marker))?.completed
    return new SetupFlow(options, Array.isArray(saved) ? saved : [])
  }

  /** Prefer `SetupFlow.load`. `saved` lists the step ids completed earlier. */
  constructor(options: SetupFlowOptions, saved: readonly unknown[] = []) {
    this.options = options
    this.steps = [
      { id: 'license', title: '同意用户协议', complete: input => {
        if (!this.options.agreement.trim()) throw new Error('安装包中的用户协议不可用')
        if (input.accepted !== true) throw new Error('请先阅读并同意用户协议')
      } },
      { id: 'components', title: '安装必要组件', complete: () => {
        const { phase, items } = this.options.installation.status()
        if (phase !== 'ready' || items.some(item => item.state !== 'ready')) {
          throw new Error('请先安装必要组件，并确认全部组件已就绪')
        }
      } },
      { id: 'appearance', title: '选择主题与界面', complete: input => this.options.setAppearance(input) },
      { id: 'migration', title: '导入旧 MAS 配置', complete: input => this.completeMigration(input) },
    ]
    this.completed = new Set(this.steps.filter(step => saved.includes(step.id)).map(step => step.id))
  }

  status() {
    const currentStep = this.initialized ? undefined : this.current.id
    return { steps: this.steps.map(({ id, title }) => ({ id, title })), currentStep, initialized: this.initialized,
      ...(currentStep === 'license' ? { license: this.options.agreement } : {}) }
  }

  requireStep(id: unknown) {
    if (this.initialized || this.advancing || this.current.id !== id) throw new Error('请按顺序完成初始化步骤')
  }

  async advance(input: Input) {
    this.requireStep(input.step)
    this.advancing = true
    const step = this.current
    try {
      await step.complete(input)
      if (this.steps.every(item => item === step || this.completed.has(item.id))) {
        await this.options.finish()
        this.initialized = true
      } else {
        await this.options.database.put(collection, { id: marker, completed: [...this.completed, step.id] })
        this.completed.add(step.id)
      }
      return this.status()
    } finally { this.advancing = false }
  }

  async previewMigration(input: Input) {
    this.requireStep('migration')
    this.previewedMigration = undefined
    const target = migrationInput(input)
    const preview = await this.options.migrationPreview(target)
    if (preview && typeof preview === 'object' && migrationCounts.some(key => Number((preview as Input)[key]) > 0)) {
      this.previewedMigration = target
    }
    return preview
  }

  private get current() {
    return this.steps.find(step => !this.completed.has(step.id)) ?? this.steps.at(-1)!
  }

  private async completeMigration(input: Input) {
    if (input.decision === 'skip') return
    if (input.decision !== 'import' || input.confirmed !== true) throw new Error('请选择是否导入，并确认导入范围')
    const target = migrationInput(input)
    if (target.root !== this.previewedMigration?.root || target.includeHistory !== this.previewedMigration.includeHistory) {
      throw new Error('请先预览同一目录和导入范围中的可导入数据')
    }
    await this.options.migrationImport({ ...target, confirmed: true })
  }
}
