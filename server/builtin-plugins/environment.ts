import { createEnvironmentFeature } from '../environment/index.ts'
import type { Feature, FeatureRuntime } from '../features.ts'

export default function createFeature(runtime: FeatureRuntime): Feature {
  return createEnvironmentFeature(runtime.files)
}
