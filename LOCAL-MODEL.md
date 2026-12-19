# ACE-Step 1.5 本地音乐服务

适用于 PulseWeave **v0.1.0-alpha.2**。

本地后端通过同一台电脑上的 HTTP 服务运行，PulseWeave 桌面程序仍可独立显示和播放音频。默认服务地址为 http://127.0.0.1:8001。ACE-Step 代码和模型权重由其上游项目提供及授权，PulseWeave 源码发布包只包含工作站、安装脚本和测试。

## Windows 安装

Windows 安装版的 PulseWeave 自带桌面运行环境。打开设置，选择本地 ACE-Step，再点击本地模型安装/启动功能，程序会下载所需的服务代码、uv、独立 Python 环境、依赖和模型权重。首次安装需要稳定网络、支持 CUDA 的 NVIDIA GPU 及其驱动，并建议准备至少 30 GB 的可用磁盘空间。API 模式无需这些本地模型文件。

安装版的模型文件位于 `%LOCALAPPDATA%\PulseWeave\managed-model` 下。安装或启动过程中，可在设置中查看进度。若检测到现有的 ACE-Step 服务，工作站可以直接使用。

### 从源码手动管理模型（开发者）

按 [README.md](README.md) 的源码运行步骤创建项目环境。若希望自行管理模型，可另外安装 Git 和 uv，使用下方脚本。以下本地模型配置已在 RTX 4080（16 GB）实机验证。

1. 双击 `Setup-Local-Model.bat`，获取 ACE-Step 官方代码并在 `local-model` 目录创建独立的 uv 依赖环境。
2. 双击 `Start-Local-Model.bat`。首次启动会自动下载模型权重，完成后保持服务窗口运行。
3. 双击 `Launch.bat` 打开工作站，在设置中选择本地 ACE-Step，地址填 `http://127.0.0.1:8001`。
4. 点击「测试连接」，连接成功后即可在 Deck A/B 输入提示词并生成。

默认使用 2B Turbo 模型及单任务 GPU 队列，关闭可选的语言模型，与 DJ 端提供的直接音乐描述相配合。此设置优先考虑显存容量、推理延迟和兼容性。16GB RTX 4080 若还有其他程序占用显存，请关闭占用大量 GPU 的程序。

若已安装 ACE-Step，可以直接启动其 REST API 并在 DJ 程序内连接现有地址，无需重新安装。

也可设置「远程 ACE-Step API」，填写兼容服务的 URL 和 Bearer Token（如服务要求），从而使用另一台机器上的模型服务。播放、音频分析和演示模式可以在当前电脑本地运行。

## 后端验证

服务启动后，在 PulseWeave 项目目录的 PowerShell 中执行以下命令进行真实模型测试：

```powershell
.\.venv\Scripts\python.exe test_local_model.py
.\.venv\Scripts\python.exe test_local_model.py --prompt "126 BPM instrumental techno, steady kick and rhythmic intro" --bpm 126 --output local-model-smoke-b.wav
```

测试会实际提交 30 秒的 124 BPM Deep House 生成请求，轮询完成状态，下载并检查 WAV 格式及音频时长，输出 local-model-smoke.wav。成功时还会报告完整任务用时和服务返回的 DiT 模型名称。ACE-Step 原生 WAV 可使用 32 位浮点编码。

用以上两首测试音乐验证 AI 转场。独立测试脚本使用 FastAPI TestClient，需要安装可选的 `httpx`：

```powershell
.\.venv\Scripts\python.exe -m pip install httpx
.\.venv\Scripts\python.exe test_local_transition.py local-model-smoke.wav local-model-smoke-b.wav
```

此独立测试将第一首音乐的末尾、第二首音乐的开头提交给 PulseWeave 的 `/transition` 接口，用 ACE-Step 重绘空白的过渡区域，并保存、验证生成的桥接音频。工作站正式使用时会根据实际转场位置选择输入乐句。测试产生的 WAV 仅写入本地，默认不纳入版本管理。

## 安装失败排查

- GitHub 下载失败时，检查网络或尝试 ACE-Step 官方 Windows 免安装包。官方包包含 Python 运行环境。
- 安装脚本使用 ACE-Step 的隔离依赖环境，并检查 CUDA 是否可用。若 CUDA 检查失败，请核对 GPU、驱动及上游 uv 安装要求。
- 服务模型权重需在首次启动时下载。如果下载失败，请参照官方安装指南切换可达的模型下载源。
- 若 8001 已被占用，可在启动脚本前设置 ACESTEP_API_PORT 环境变量，并在 PulseWeave 界面填写对应地址。
- 官方资料：[项目](https://github.com/ACE-Step/ACE-Step-1.5)、[安装指南](https://github.com/ACE-Step/ACE-Step-1.5/blob/main/docs/en/INSTALL.md)、[REST API](https://github.com/ACE-Step/ACE-Step-1.5/blob/main/docs/en/API.md)。

## 当前实机验证结果

测试系统使用 Windows、RTX 4080（16 GB），ACE-Step 官方代码 commit 2e59c9d，隔离依赖 PyTorch 2.7.1+cu128，4 个官方权重文件（合计约 9.33 GiB）。实测 ACE-Step Turbo 2B，CUDA 推理、CPU 卸载、单 GPU 任务队列。

| 验证场景 | 实测结果 |
| --- | --- |
| 本地 Deep House 生成 | 30 秒，48 kHz 双声道 WAV，成功 |
| 本地 Techno 生成（模型已加载） | 30 秒，实测任务用时 4.1 秒 |
| PulseWeave AI 重绘转场 | 8.00 秒，48 kHz，实测用时 4.2 秒 |
| PulseWeave `/generate` 接口 | 20 秒，48 kHz 双声道，HTTP 200，实测用时 4.1 秒 |

以上时间为本机测试值，冷启动、歌曲长度、生成步数及 GPU 负载会改变速度。音频样本已确认包含有效非零数据，夜店现场的主观听感和长期连续播放稳定性仍需实际试听。
