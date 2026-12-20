import { createUpdatesFeature } from '../updates.ts'
import type { FeatureRuntime } from '../features.ts'

export default function createFeature({ dataDir, desktopHost }: FeatureRuntime) {
  return createUpdatesFeature(dataDir, desktopHost ? process.env.MAS_DESKTOP_VERSION : undefined)
}
