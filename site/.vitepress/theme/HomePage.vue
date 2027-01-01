<script setup lang="ts">
import { withBase } from 'vitepress'

const steps = [
  { title: '装好脚本', text: '先让 MAA、BetterGI 这类脚本单独跑通。' },
  { title: '新建托管', text: '选择专项，填上脚本和模拟器的位置，添加账号。' },
  { title: '排进队列', text: '定好时间。到点后按顺序一个个跑，失败可以重试。' },
  { title: '看结果', text: '成功还是失败会推送到手机，日志留在历史里。' },
]
const games = ['明日方舟', '终末地', '原神', '星穹铁道', '绝区零', '鸣潮', '异环', '蔚蓝档案', '重返未来：1999', '星塔旅人', '无限暖暖']
</script>

<template>
  <div class="home">
    <section class="hero">
      <div class="hero-inner">
        <div class="hero-text">
          <p class="name">MASuzuran</p>
          <h1>每天的游戏脚本，到点自己跑完</h1>
          <p class="lead">管理多个脚本和账号，按队列定时运行，把结果告诉你。所有功能都是插件，缺什么可以自己写。</p>
          <div class="actions">
            <a class="primary" :href="withBase('/guide/install')">安装 MASuzuran</a>
            <a class="secondary" :href="withBase('/develop/quick-start')">写一个插件</a>
          </div>
        </div>
        <img class="window" :src="withBase('/avatar.jpg')" width="384" height="384" alt="雨夜的窗边，狐耳少女在台灯下写记录">
      </div>
    </section>

    <section class="band">
      <h2>从装好到每天自动运行</h2>
      <ol class="steps">
        <li v-for="step in steps" :key="step.title"><strong>{{ step.title }}</strong><span>{{ step.text }}</span></li>
      </ol>
      <img class="shot" :src="withBase('/images/history.jpg')" width="1700" height="1062" loading="lazy" alt="运行历史页面，左侧是运行记录，右侧是日志">
      <p><a :href="withBase('/guide/first-run')">跟着做一遍</a></p>
    </section>

    <section class="band split">
      <div>
        <h2>已经支持的游戏</h2>
        <p>每个游戏由专门的插件接入对应的脚本。不在列表里的，可以用通用脚本运行任意程序。</p>
        <p><a :href="withBase('/guide/adapters')">查看脚本和版本要求</a></p>
      </div>
      <ul class="games"><li v-for="game in games" :key="game">{{ game }}</li></ul>
    </section>

    <section class="band develop">
      <h2>几十行就是一个插件</h2>
      <p>声明设置，控制台生成表单。声明页面，控制台负责显示和权限。保存代码后立即重新加载。</p>
      <div class="vp-doc"><slot /></div>
      <ul class="links">
        <li><a :href="withBase('/develop/quick-start')">写第一个插件</a></li>
        <li><a :href="withBase('/develop/notification-channel')">做一个通知渠道</a></li>
        <li><a :href="withBase('/develop/adapter')">接入新的游戏脚本</a></li>
        <li><a :href="withBase('/develop/with-ai')">让 AI 来写</a></li>
      </ul>
    </section>

    <p class="notice">MASuzuran 仍是测试版本，更新可能带来不兼容的改动。升级前请先<a :href="withBase('/guide/data')">备份</a>。</p>
  </div>
</template>

<style scoped>
.hero { overflow: hidden; background: var(--suzuran-night); color: #f2f4fb; }
.hero-inner {
  display: grid; grid-template-columns: minmax(0, 1fr) 360px; align-items: center; gap: 64px;
  max-width: 1120px; margin: 0 auto; padding: 72px 32px;
}
.name { margin: 0 0 12px; font-size: 20px; font-weight: 600; color: var(--suzuran-lamp); }
h1 { margin: 0; font-size: clamp(34px, 4.6vw, 56px); font-weight: 700; line-height: 1.25; text-wrap: balance; }
.lead { max-width: 32em; margin: 24px 0 0; font-size: 18px; line-height: 1.8; text-wrap: pretty; color: #ccd4ea; }
.actions { display: flex; flex-wrap: wrap; gap: 12px; margin-top: 36px; }
.actions a { padding: 11px 22px; border-radius: 8px; font-size: 16px; font-weight: 600; }
.primary { background: var(--suzuran-lamp); color: #2b2410; }
.primary:hover { background: #ffe5ae; }
.secondary { border: 1px solid #6f7fab; color: #f2f4fb; }
.secondary:hover { border-color: #f2f4fb; }
.hero a:focus-visible { outline: 3px solid #fff; outline-offset: 3px; }
/* 台灯的光从窗里透出来。 */
.window { width: 100%; height: auto; border-radius: 25%; box-shadow: 0 0 90px rgba(255, 201, 104, 0.34); }

.band { max-width: 1120px; margin: 0 auto; padding: 72px 32px 0; }
h2 { margin: 0 0 16px; font-size: 28px; font-weight: 700; line-height: 1.4; }
.band p { max-width: 40em; margin: 0 0 16px; line-height: 1.8; color: var(--vp-c-text-2); }
.band a, .notice a { color: var(--vp-c-brand-1); font-weight: 600; text-decoration: underline; text-underline-offset: 4px; }

.steps { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 28px; margin: 24px 0 36px; padding: 0; counter-reset: step; list-style: none; }
.steps li { counter-increment: step; padding-top: 14px; border-top: 3px solid var(--vp-c-brand-2); }
.steps strong { display: block; margin-bottom: 6px; font-size: 18px; }
.steps strong::before { content: counter(step) '. '; }
.steps span { line-height: 1.7; color: var(--vp-c-text-2); }
.shot { width: 100%; height: auto; margin-bottom: 20px; border: 1px solid var(--vp-c-divider); border-radius: 10px; }

.split { display: grid; grid-template-columns: minmax(0, 2fr) minmax(0, 3fr); gap: 56px; }
.games { display: flex; flex-wrap: wrap; align-content: flex-start; gap: 6px 28px; margin: 0; padding: 0; list-style: none; font-size: 22px; font-weight: 600; line-height: 1.8; }

.links { display: flex; flex-wrap: wrap; gap: 12px 32px; margin: 24px 0 0; padding: 0; list-style: none; }
.notice { max-width: 1120px; margin: 72px auto; padding: 0 32px; color: var(--vp-c-text-2); }

@media (max-width: 860px) {
  .hero-inner { grid-template-columns: minmax(0, 1fr); gap: 40px; padding: 48px 24px; }
  .window { max-width: 260px; }
  .band { padding: 56px 24px 0; }
  .steps { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .split { grid-template-columns: minmax(0, 1fr); gap: 20px; }
  .games { font-size: 19px; }
  .notice { margin: 56px 0; padding: 0 24px; }
}
@media (max-width: 480px) { .steps { grid-template-columns: minmax(0, 1fr); } }
</style>
