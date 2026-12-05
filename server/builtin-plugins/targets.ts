import { targetFeatures } from '../targets.ts'
import type { Feature, FeatureRuntime } from '../features.ts'

export default function createFeature(runtime: FeatureRuntime, id: string): Feature {
  const feature = targetFeatures(runtime.files).find(feature => feature.id === id)
  if (!feature) throw new Error(`Unknown target plugin: ${id}`)
  return feature
}
