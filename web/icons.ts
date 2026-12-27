import {
  Bell, Box, Calendar, Collection, Connection, DataAnalysis, Download, FolderOpened, Grid, Histogram, Iphone, Key,
  List, Medal, Monitor, Operation, Setting, ShoppingBag, Tickets, Timer, VideoPlay, Wallet,
} from '@element-plus/icons-vue'
import type { Component } from 'vue'

const icons: Record<string, Component> = {
  bell: Bell,
  workflow: Box,
  box: Box,
  calendar: Calendar,
  collection: Collection,
  community: Medal,
  connection: Connection,
  dashboard: Grid,
  devices: Monitor,
  emulators: Iphone,
  environment: Monitor,
  games: VideoPlay,
  grid: Grid,
  history: Timer,
  installations: FolderOpened,
  list: List,
  logger: Tickets,
  maafw: Connection,
  market: ShoppingBag,
  monitor: Monitor,
  notifications: Bell,
  plans: Calendar,
  plugins: Box,
  queues: List,
  scheduler: List,
  scripts: Collection,
  setting: Setting,
  settings: Setting,
  timer: Timer,
  tokens: Key,
  updates: Download,
}

export function pageIcon(id: string, name?: string) {
  return icons[id] || (name && icons[name.toLowerCase()]) || Operation
}

const metricIcons = [Collection, List, Calendar, DataAnalysis, Histogram, Wallet]

export function metricIcon(index: number) {
  return metricIcons[index % metricIcons.length]
}
