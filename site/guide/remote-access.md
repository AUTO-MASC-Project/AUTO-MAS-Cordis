# 远程访问

默认只有本机能打开控制台。这一页说明怎么从手机或外网访问。

::: danger 先启用登录
MASuzuran 能在电脑上启动程序、浏览目录。不要在没有登录保护的情况下开放到局域网或公网。
:::

## 局域网

1. 打开「全局设置 → 服务与访问」。
2. 「监听地址」改为 `0.0.0.0`，保存。
3. 重启 MASuzuran。
4. 在同一页的「当前访问地址」里，找到局域网地址，在手机上打开。

打不开时，检查 Windows 防火墙是否允许访问。局域网的 HTTP 不加密，只在可信的网络里使用。

## 通过域名和 HTTPS

MASuzuran 自己只提供 HTTP，证书交给 Caddy、Nginx 等反向代理。

先在「服务与访问」里设置：

| 设置 | 值 |
| --- | --- |
| 监听地址 | 反向代理在同一台电脑时保持 `127.0.0.1` |
| 起始端口 | 固定一个，例如 `5141` |
| 后续尝试端口数 | `0`，避免端口变化 |
| HTTPS 反代地址 | 例如 `https://mas.example.com`，每行一个 |

保存并重启，再配置反向代理。

::: code-group

```caddyfile [Caddy]
mas.example.com {
	reverse_proxy 127.0.0.1:5141
}
```

```nginx [Nginx]
location / {
	proxy_pass http://127.0.0.1:5141;
	proxy_set_header Host $host;
	proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
	proxy_http_version 1.1;
	proxy_set_header Upgrade $http_upgrade;
	proxy_set_header Connection "upgrade";
}
```

:::

Caddy 会自动申请证书。Nginx 的这段放在已经配好证书的 `server` 里。

页面能打开但数据不刷新，通常是反向代理没有转发 WebSocket。

## 代理上网

MASuzuran 访问外网用的代理在「全局设置 → 网络」里设置，插件市场、更新和通知都会使用。默认读取启动时的 `HTTP_PROXY` 等环境变量。脚本程序自己联网时，使用脚本自己的设置。
