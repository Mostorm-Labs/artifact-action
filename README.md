# GitHub Actions 产物中转

`upload` 和 `download` 在可信任务之间传递单个文件或目录。默认使用共享 POSIX 文件系统。设置 `storage: remote`、`provider: oss` 后，Windows x64、Linux 和 macOS Runner 可以通过阿里云 OSS 交换 ZIP。两种模式都不使用 GitHub Artifacts，产物不会出现在 GitHub 的 Artifacts 页面。

Runner 需要支持 Node 24 JavaScript Action。仓库随附打包后的 `ali-oss` 和 ZIP 依赖，调用方无需安装 CLI、执行 `npm install` 或预先写入云凭据配置文件。

## 远程模式

以下示例从 Ubuntu 向 Windows 传输一个目录。将两处 `FULL_COMMIT_SHA` 替换为同一份已审查的完整提交 SHA。先创建私有桶，设置仓库变量 `OSS_BUCKET` 和对应的 Actions Secrets。临时凭据还需传入 `sts-token`。

```yaml
permissions:
  contents: read

jobs:
  build:
    runs-on: ubuntu-latest
    outputs:
      digest: ${{ steps.store.outputs.artifact-digest }}
      attempt: ${{ steps.store.outputs.run-attempt }}
    steps:
      - run: mkdir dist && echo hello > dist/example.txt
      - uses: Mostorm-Labs/artifact-action/upload@FULL_COMMIT_SHA
        id: store
        with:
          storage: remote
          provider: oss
          bucket: ${{ vars.OSS_BUCKET }}
          region: cn-hangzhou
          access-key-id: ${{ secrets.ALIYUN_ACCESS_KEY_ID }}
          access-key-secret: ${{ secrets.ALIYUN_ACCESS_KEY_SECRET }}
          name: app
          path: dist
          retention-days: 3

  consume:
    needs: build
    runs-on: windows-2025
    steps:
      - uses: Mostorm-Labs/artifact-action/download@FULL_COMMIT_SHA
        with:
          storage: remote
          provider: oss
          bucket: ${{ vars.OSS_BUCKET }}
          region: cn-hangzhou
          access-key-id: ${{ secrets.ALIYUN_ACCESS_KEY_ID }}
          access-key-secret: ${{ secrets.ALIYUN_ACCESS_KEY_SECRET }}
          name: app
          path: restored
          run-attempt: ${{ needs.build.outputs.attempt }}
          expected-digest: ${{ needs.build.outputs.digest }}
      - run: Get-Content restored/example.txt
```

### 存储与授权

每次上传只提交一个 ZIP，避免把部分文件当成完整产物。对象键固定为 `artifacts/<repository-id>/<run-id>/<run-attempt>/<name>.zip`。对象元数据保存过期时间、原始大小、文件数与归档 SHA-256。使用 HTTPS 和 OSS V4 签名。地域支持 `cn-hangzhou` 或 `oss-cn-hangzhou`。不接受自定义服务地址。

- 给专用凭据授予目标桶所需前缀上的 `oss:PutObject`、`oss:AbortMultipartUpload` 和 `oss:GetObject`，可按上传和下载分别授权。自动检索历史尝试还需要桶级 `oss:ListObjects`，限定在对应前缀。显式指定 `run-attempt` 时无需列举。
- 使用未启用版本控制的私有桶，开启阻止公共访问。上传设置 `x-oss-forbid-overwrite: true`。OSS 启用或暂停版本控制时不能依赖该请求头防覆盖。SDK 对大文件分片上传，分片大小 8 MiB、并发 4，网络请求最多重试两次，失败时尝试中止未完成的分片。
- 远程模式默认保留 3 天。Action 在下载时拒绝过期对象。**物理删除由桶生命周期负责**，请另行配置对象过期和未完成分片清理。桶的清理时间短于输入的保留期时，以实际对象是否存在为准。
- 只在可信任务中使用，不要向不可信的 PR 暴露凭据。仓库 ID 和路径只用于命名。若多仓库共用密钥，实际隔离范围取决于授权策略。不要把私钥、默认云配置文件或令牌放入上传目录。
- 签名或发布任务应从上游 Job Outputs 独立取得 `expected-digest` 和 `run-attempt`。同一存储中的摘要只能检测意外损坏，不能证明来源。下载先写临时文件，核对归档 SHA-256 后才解压，检查文件数和大小后再将临时目录改名为目标目录。
- 归档和解压后的数据各限 32 GiB，最多 100,000 个文件。需留出临时磁盘空间。拒绝绝对路径、目录穿越、重复文件名、链接、Windows 保留名及不兼容字符。使用临时目录时应保留 Runner 对目录的独占访问权。

## 本地模式

在自托管 Linux Runner 上预先创建 `/var/lib/mostorm/artifacts` 或指定自定义绝对路径，放在工作区和 Runner 临时目录之外。要求上传与下载任务共享同一文件系统、相同 UID 和受信任的专用账号。建议目录权限为 `0700`，路径中不允许符号链接。仅标签相同不保证共享存储。

```yaml
- uses: Mostorm-Labs/artifact-action/upload@FULL_COMMIT_SHA
  id: store
  with:
    name: pages
    path: apps/web/dist
- uses: Mostorm-Labs/artifact-action/download@FULL_COMMIT_SHA
  with:
    name: pages
    path: restored
    expected-digest: ${{ steps.store.outputs.artifact-digest }}
```

本地文件保存在 `<storage-root>/<repository-id>/<run-id>/<attempt>/<name>/{files/,metadata.json}`。默认保留 7 天。使用存储账号定期执行 `node src/cleanup.mjs /var/lib/mostorm/artifacts` 预览，再加 `--apply` 清理过期数据。该命令不处理 OSS。不要使用 root 运行。中断遗留的 `.staging-*` 目录需在空闲时检查。

## 公共接口

| 输入 | 行为 |
| --- | --- |
| `storage` | 可选，默认 `local`。远程模式指定 `remote` 和 `provider: oss` |
| `name` | 字母或数字开头，接受字母、数字、点、下划线和短横线，最长 128 个字符 |
| `path` | 上传一个文件或目录，保留文件名或目录内容。下载写入尚不存在的目录。不支持 glob |
| `include-hidden-files` | 仅上传，默认排除以点开头的子文件及子目录 |
| `if-no-files-found` | 仅上传，可选 `error`（默认）、`warn`、`ignore`。空目录不归档 |
| `retention-days` | 仅上传，取值 1–90 天 |
| `run-id` | 仅下载，默认本次运行。跨运行仅限同一仓库，必须提供 `expected-digest` |
| `run-attempt` | 仅下载，默认取有此产物的最新尝试。本次运行不读取未来尝试。损坏或过期时直接失败 |
| `expected-digest` | 仅下载，64 位小写十六进制 SHA-256 |

两个入口都输出 `artifact-id`（仓库 ID、运行 ID、尝试序号和名称）、`artifact-size`（未压缩字节数）、`run-attempt`、`artifact-path` 和 `artifact-digest`。远程上传的路径是 `oss://` URI，其他路径是本地绝对路径。远程摘要针对 ZIP 原始字节，本地摘要沿用规范化文件清单算法，不能跨模式比较。POSIX 恢复权限为 `0600` 或 `0700`。

## 开发与测试

在 Node 24 下执行 `npm test`。测试使用临时目录和回环地址上的模拟 OSS 服务，无需真实凭据。在 Windows 上只运行 `node --test test/remote.test.mjs`。更新依赖时执行 `npm ci --ignore-scripts`、`npm run build`，提交锁文件、`dist/vendor.cjs` 与第三方许可声明。CI 使用 `npm run check-dist` 核对构建结果。

[MIT 许可证](LICENSE)
