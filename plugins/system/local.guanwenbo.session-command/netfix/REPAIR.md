# 网络问题手动修复指南（/etc/resolver 安全版）

> 本方案**不改动系统 DNS、无常驻进程**：只在 `/etc/resolver/` 为被屏蔽的几个域名
> 写规则指向公共 DNS（223.5.5.5 / 119.29.29.29），其余所有流量走系统原 DNS。
> 因此不存在「转发器崩溃导致全网瘫痪」的风险——删掉规则文件即完全还原。

## 方式一：插件面板（推荐）

打开「会话指挥中心」面板 → 网络解锁卡片 → 点「**还原网络设置**」。

## 方式二：一条命令还原（终端）

```bash
sudo bash "<插件目录>/netfix/dns-teardown.sh"
```

正式安装后插件目录一般在：
`~/.pi-desktop/plugins/installed/local.guanwenbo.session-command`

## 方式三：纯手动（不依赖脚本）

```bash
# 删除本插件写入的规则文件（都带 session-command-netfix 标记）
sudo rm -f /etc/resolver/trycloudflare.com \
           /etc/resolver/argotunnel.com \
           /etc/resolver/cftunnel.com \
           /etc/resolver/tailscale.com \
           /etc/resolver/localhost.run \
           /etc/resolver/pinggy.io

# 刷新 DNS 缓存
sudo dscacheutil -flushcache
sudo killall -HUP mDNSResponder
```

> 系统 DNS 从未被改动，**无需** networksetup 恢复。

## 验证

```bash
ls /etc/resolver/                          # 不应再有上述域名文件
dscacheutil -q host -a name www.baidu.com  # 正常解析（一直走系统 DNS）
```

## 清理历史残留（仅早期 v1 版本需要）

如果你装过早期「整机 DNS 转发」版本，先执行：
```bash
sudo launchctl bootout system/com.guanwenbo.session-command-dns 2>/dev/null
sudo rm -f /Library/LaunchDaemons/com.guanwenbo.session-command-dns.plist
sudo networksetup -setdnsservers Wi-Fi Empty
sudo pkill -f dns-forwarder.cjs
```
当前版本不涉及这些。