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
- 表单留空表示保留原值。表单提交 `$clearSecrets: [字段键]` 表示清除。编辑页对已保存的字段显示"已保存，留空保持不变"和"清除"按钮，宿主永远不把值发回浏览器。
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

## 3. 迁移结果

不做迁移和兼容层：旧版本专项自己保存的 `*Secret` 值不再识别，用户需要重新填写一次。

| 专项 | 字段 |
|---|---|
| 宿主 | 账号 Server 酱 SendKey |
| zenless | `gameLogin`、`gamePassword`（账号） |
| bettergi | `gameAccount`、`gamePassword`（账号） |
| baah、maafw、m9a、mss | `mirrorCdk`（托管） |

不在本契约范围内的：

- 插件配置（Schemastery）已由宿主整体加密。
- Webhook 插件自己的目标表已自行加密。
- 设置页里"用了就丢"的一次性密码输入（如 zenless 的原生配置编辑、maafw-projects 的更新 CDK）不保存，不受影响。

## 4. 将来：跨插件凭据

plugin-community 有自己的账号和凭据表（米游社、森空岛等），目前不对外提供服务，也和宿主账号没有关联。设想的方向：

- 字段新增 `kind: 'credential-ref'`，值是"提供方 + 凭据 id"，由提供方插件实现 `reveal`，宿主负责权限检查和打码。
- 专项声明需要哪类凭据（如"米哈游通行证"），账号表单里直接选已登录的社区账号，不再重复存一份。

这部分等 C2 字段模型定下来以后再细化。
