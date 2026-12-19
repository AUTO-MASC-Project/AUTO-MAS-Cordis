import type { Feature, FeatureRuntime } from '../features.ts'

export default function createFeature({ database, storageDrivers }: FeatureRuntime): Feature {
  return { id: 'storage', name: '配置存储', description: '跨数据库的模型、引用、查询与事务', required: true,
    component: { provide: ['mas.database', 'mas.storage-drivers'], apply(ctx) {
    ctx.provide('mas.database', database)
    ctx.provide('mas.storage-drivers', storageDrivers)
  } } }
}
