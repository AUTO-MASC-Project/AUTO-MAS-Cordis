# C5 凭据契约

> 所属契约体系与例外原则见 [README.md](README.md)。
> 状态：已实现（宿主 `server/field-secrets.ts`，2026-12-16）。下文接口以代码为准。

## 0. 一句话

**密码类字段由宿主统一密封保存、在运行时按需解密，解密出的值自动从本次运行的输出里打码。专项不再自己加密。**

## 1. 现状与问题（实现前）

- 宿主不加密 `kind: 'password'` 字段。专项各自在 `prepare` / `prepareAccount` 里用 `CredentialVault('plugin')` 加密：
  - zenless 和 bettergi 的游戏账号、密码。
  - baah、maafw、m9a、mss 的 Mirror 酱 CDK。
  - 每家各写一套"留空保留、勾选清除、运行时解密、自己打码"。
- 加密上下文只用固定字符串（如 `zenless-account:gameLogin`），没有绑定账号。把一个账号的密文复制到另一个账号也能解开。
- 运行日志没有宿主级脱敏，全靠专项自己替换。
- 账号的 Server 酱 SendKey 是密码类字段，却以明文存在账号表里。

## 2. 契约

### 2.1 保存

- 托管字段和账号字段中，所有 `kind: 'password'` 的字段在保存时由宿主密封。存储值放在**同一个键**下，形如 `{ $sealed: EncryptedCredential }`。
- 加密上下文是 `field-secret:<script|account>:<所属 id>:<字段键>`。密文换到别的托管、账号或字段后无法解密。
- 表单留空表示保留原值。表单提交 `$clearSecrets: [字段键]` 表示清除。编辑页对已保存的字段显示"已保存，留空保持不变"和"清除"按钮。页面、查询和保存的返回里只有"已保存"这个状态，不带值；要看内容只能走 §2.5 的单独查看。
- 密封发生在 `prepare` / `prepareAccount` **之前**：钩子拿到的是密封对象，不是明文。钩子只能原样保留它（或丢弃），用 `isSealed()` 判断是否已填写。同一键下传回别的密封值会被拒绝。
- 复制托管或账号时，宿主为副本重新密封。

### 2.2 运行时取用

```ts
// RunOptions.credentials，由 adapterFeature 提供
interface RunCredentials {
  has(key: string): boolean                        // 先看账号，再看托管
  reveal(key: string): Promise<string | undefined> // 解密；之后该值在本次运行的输出里打码
  cdk(): Promise<string | undefined>               // 所选脚本程序的 Mirror酱 CDK，未填时为全局 CDK；同样打码
  mask(value: string): void                        // 由凭据派生出的值（令牌等）也要打码时调用
}
```

- 解密出的值（4 个字符以上）会在日志、动作事件、运行中通知、结果和输出里统一替换为 `******`。
- 只在确实要用时才 `reveal`，不要为了"检查有没有填"而解密，用 `has` 即可。

### 2.3 宿主自己的凭据

- 账号的 Server 酱 SendKey 同样密封保存，发送通知时由通知中心解密成路由目标。

### 2.4 可声明的例外

| kind | 含义 | 要求 |
|---|---|---|
| `credential.handoff` | 把明文交给脚本（写配置文件、命令行参数） | 写入脚本目录时必须走 C1 的托管会话，并在结束后还原；同时声明 `isolation.plaintext`。命令行参数会出现在进程列表里，能用文件就不用参数 |

当前用例：zenless（绝区零一条龙只能从实例配置读明文账号密码）。

### 2.5 查看已保存的内容

4 级及以上的账号可以在**可信连接**内随时重新查看已保存的加密内容。3 级及以下、预览模式和不可信的连接都不行，插件不能放宽。

- 控制台在已保存的密码框旁显示「查看」。每次点击单独请求一个字段：`POST /api/ui/v1/reveal`，请求体 `{ source, input }`。
- 宿主每次都重新检查登录状态、等级、连接和该字段的等级；取出内容后、返回之前再检查一次。
- 明文只出现在这一次响应里（`cache-control: no-store`）。它不进日志、运行记录、修改记录、事件推送和页面缓存；控制台只把它留在当前输入框的内存里，隐藏、离开或刷新后就没有了，也不会当作新值提交。
- 宿主日志只记录「谁查看了哪一项」，不含内容。
- 查看不是查询也不是动作：工作流、MCP 等按操作 ID 调用的入口取不到明文。

宿主已经覆盖的内容，插件不用另外处理：

| 内容 | 密文源 |
|---|---|
| 账号的密码字段（含单独通知里的密码） | `accounts.secret` |
| 托管的密码字段 | `scripts.secret` |
| 脚本程序的 CDK | `installations.secret` |
| 插件配置里 `role('secret')` 的项 | `plugins.secret` |

插件自己密封的内容（自己的数据表、`list` 子表单里的密码）登记一个密文源，再在字段上写 `reveal`：

```ts
ui.secretSource(ctx, 'demo.token', {
  level: 5,                                   // 缺省 4，低于 4 登记时报错
  async reveal(input, actor) {                // 返回 undefined 表示没有已保存的内容
    const row = await targets.get(input.id)
    return row && vault.reveal(row.token, `demo-token:${row.id}`)
  },
})

// 只在确实已保存时写
{ key: 'token', label: '令牌', kind: 'password', saved: true, reveal: { source: 'demo.token', input: { id: row.id } } }
```

- `list` 子表单的字段按类型共用，不写 `saved`，只写 `reveal: { source }`。控制台把该项存储的引用放进 `input.value`，处理函数用它找到内容。
- `input` 只放定位用的标识，不放内容。处理函数要自己核对标识对应的记录存在，并且只返回登记时说明的那一类内容。
- 出错信息里不要带密文或明文。

无法查看的内容：登录账号的密码只保存校验值，任何人都看不到，忘记时只能重设；一次性输入的密码不保存。

### 2.6 可信连接

满足下面任意一条才算可信，其余一律不算：

1. **本机直连**：连接来自本机回环地址，访问地址也是回环地址（`127.0.0.1`、`localhost`、`[::1]`），并且没有经过代理（没有 `Forwarded`、`X-Forwarded-*` 请求头）。桌面版和 SSH 隧道属于这一类。
2. **已配置的 HTTPS 地址**：连接来自本机上的反向代理，访问地址是设置里登记过的 HTTPS 地址，请求的来源（`Origin`）就是该地址；代理带了 `X-Forwarded-Proto` 时，它必须是 `https`。

因此下面这些不可信：局域网或公网上的 HTTP 明文访问；反向代理和 MASC 不在同一台机器（含经过 Docker 网桥转发），因为代理到 MASC 这一段是明文，宿主也无法确认对方就是那台代理。

不可信时「查看」按钮仍然显示，点击后说明原因和办法。保存、清除密码不受影响。

## 3. 迁移结果

不做迁移和兼容层：旧版本专项自己保存的 `*Secret` 值不再识别，用户需要重新填写一次。

| 专项 | 字段 |
|---|---|
| 宿主 | 账号 Server 酱 SendKey |
| zenless | `gameLogin`、`gamePassword`（账号） |
| bettergi | `gameAccount`、`gamePassword`（账号） |
| baah、maafw、m9a、mss | `mirrorCdk`（托管） |

不在本契约范围内的：

- 插件配置（Schemastery）已由宿主整体加密，查看见 §2.5。
- 插件自己的数据表（如 Webhook 目标）由插件自行加密，要能查看时登记密文源（§2.5）。
- 设置页里"用了就丢"的一次性密码输入（如 zenless 的原生配置编辑、maafw-projects 的更新 CDK）不保存，不受影响。

## 4. 将来：跨插件凭据

plugin-community 有自己的账号和凭据表（米游社、森空岛等），目前不对外提供服务，也和宿主账号没有关联。设想的方向：

- 字段新增 `kind: 'credential-ref'`，值是"提供方 + 凭据 id"，由提供方插件实现 `reveal`，宿主负责权限检查和打码。
- 专项声明需要哪类凭据（如"米哈游通行证"），账号表单里直接选已登录的社区账号，不再重复存一份。

这部分等 C2 字段模型定下来以后再细化。
