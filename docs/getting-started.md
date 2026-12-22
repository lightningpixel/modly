# User Setup Guide

This guide walks you through checking whether your computer can run local AI 3D models, installing Modly, adding your first model extension, and generating a 3D model — without using the command line.

---

## 1. Check your computer before installing

> [!WARNING]
> **If your computer has less than 16 GB of system RAM, do not install Modly for local AI 3D generation.** Local 3D models need substantial memory to install and run; machines with 8 GB RAM (or low VRAM) will stall or crash with out-of-memory errors.

Local AI generation uses two separate kinds of memory:

- **System RAM** is your computer's main memory (used when loading models and running the app).
- **GPU VRAM** is the dedicated memory on your graphics card (used for the 3D AI calculations). On **Apple Silicon Macs** (M1/M2/M3/M4), RAM and VRAM share the same unified memory pool.

### Minimum recommended baseline

| Component | Baseline for local AI generation |
|-----------|----------------------------------|
| Operating system | Windows 10/11 (64-bit), Linux (64-bit), or macOS on Apple Silicon (Intel Macs are not supported) |
| System RAM | **16 GB minimum** (32 GB+ for TripoSG) |
| Graphics card (VRAM) | **16 GB VRAM** recommended minimum (NVIDIA GeForce/RTX, AMD Radeon RDNA 2+, or Apple Silicon) |
| Graphics drivers | **Up to date** — update NVIDIA or AMD drivers before installing extensions |
| Free disk space | **20+ GB on a local SSD** (each model extension + weights takes several GB) |

### How to check your RAM and GPU

- **Windows:** Press `Ctrl + Shift + Esc` to open **Task Manager** → open the **Performance** tab. Check **Memory** for your system RAM, and click **GPU** to see your graphics card name and **Dedicated GPU memory** (VRAM).
- **macOS:** Click the Apple menu () → **About This Mac**. Confirm the **Chip** says Apple M1/M2/M3/M4 (not Intel) and check **Memory**.
- **Linux:** Open **System Monitor** or your desktop's **About** page to check RAM and GPU model.

---

## 2. Pick a model extension that fits your PC

Modly itself is the desktop app; the AI models are installed separately as **extensions** from inside the app. Choose the extension that matches your hardware:

| Model extension | Best for | Minimum RAM | Recommended VRAM | Important notes |
|-----------------|----------|-------------|------------------|-----------------|
| **Hunyuan3D 2 Mini** (`modly-hunyuan3d-mini-extension`) | Mid- to high-end PCs (recommended starting point) | 16 GB+ | 16 GB | Good balance of quality and speed. Also available in **Turbo** and **Fast** variants. |
| **Trellis2 GGUF** (`modly-trellis2-gguf-extension`) | Mid- to high-end PCs | 16 GB+ | 16 GB | **Requires up-to-date graphics drivers**, or its modules may refuse to install. Lets you choose smaller or larger GGUF quantizations. |
| **TripoSG** (`modly-triposg-extension`) | High-end PCs | **32 GB+** | 16 GB+ | Needs at least **32 GB system RAM**, even on low settings. |

### Extension repository URLs (copy one for Step 4)

- **Hunyuan3D 2 Mini:** `https://github.com/lightningpixel/modly-hunyuan3d-mini-extension`
- **Hunyuan3D 2 Mini Turbo:** `https://github.com/lightningpixel/modly-hunyuan3d-mini-turbo-extension`
- **Hunyuan3D 2 Mini Fast:** `https://github.com/lightningpixel/modly-hunyuan3d-mini-fast-extension`
- **Trellis2 GGUF:** `https://github.com/lightningpixel/modly-trellis2-gguf-extension`
- **TripoSG:** `https://github.com/lightningpixel/modly-triposg-extension`

---

## 3. Install Modly and finish first-run setup

1. Open the [Releases](https://github.com/lightningpixel/modly/releases/latest) page and download the installer for your operating system:
   - **Windows:** `Modly-Setup-<version>.exe`
   - **macOS (Apple Silicon only):** `Modly-<version>-arm64.dmg`
   - **Linux:** `Modly-<version>.AppImage`
2. Run the installer and launch **Modly**.
3. On the first launch, Modly asks you to **choose a data folder** where extensions, downloaded models, and your projects will be stored. Pick a folder on a **fast local SSD** with plenty of free space, then click **Continue**.
4. Wait while Modly sets up its bundled Python environment automatically. You do not need to install Python yourself. Once setup finishes, the app opens automatically.

> [!NOTE]
> If you have an AMD Radeon GPU on Windows or Linux, Modly detects it automatically and installs the matching ROCm packages. Make sure your AMD Adrenalin driver (Windows, 26.2.2 or newer) or Linux kernel driver is up to date. See [Running on AMD ROCm](running-on-amd-rocm.md) for details.

---

## 4. Install a 3D model extension

1. Click **Extensions** in the left sidebar, then click **Install from GitHub**.

   ![Install from GitHub](install-from-github.png)

2. Paste the HTTPS URL of the extension you picked in Step 2 and confirm.

   ![Enter extension URL](install-extension.png)

3. Wait for the extension's dependencies to install. This only happens once per extension and may take several minutes on the first run.
4. Once installed, open the extension and click **Download** to download the model weights (or select a quantization variant if offered).

   ![Install models](install-models.png)

---

## 5. Generate your first 3D model

1. **Prepare a clean input image (optional but recommended):** Open **Image Studio** in the sidebar, drop or paste a photo of a single object, and use **Remove background** / **Crop** / **Auto-frame** so the subject is centered on a clean background. Then click **Send to Generate**.
2. **Generate:** On the **Generate** page, pick your downloaded model (or a workflow), adjust settings if needed, and click **Generate 3D Model**.
   - Keep an eye on the live RAM / VRAM indicators in the top bar while generating.
   - If you are trying **Workflows** for the first time, start simple: connect `Image` → `Generate Mesh` → `Add to Scene`, then select that workflow on the **Generate** page.
3. **Export:** When generation finishes, inspect the mesh in the 3D viewer and export it as GLB, STL, OBJ, or PLY (or send it to your slicer).

---

## 6. Troubleshooting common problems

### Extension setup fails (especially Trellis2)
- Update your **NVIDIA** or **AMD** graphics driver to the latest stable version, reboot your computer, and try **Repair** or reinstalling the extension from the **Extensions** page.
- Confirm you have enough free disk space on the drive holding your Modly data folder (**Settings → Storage**).

### Out of RAM / Windows virtual memory crash
- Close web browsers and other memory-heavy apps before generating.
- If you are running **TripoSG**, verify your computer has at least **32 GB RAM**; on 16 GB systems, switch to **Hunyuan3D 2 Mini**.
- On Windows, ensure your system paging file (Virtual Memory) is not disabled or capped too low.

### Out of VRAM (GPU memory) error
- Close games, 3D software, video editors, or other AI apps that use your GPU.
- Lower the model's detail / resolution settings (for example `octree_resolution` or a smaller GGUF quantization if available).
- Use **Unload models** when switching between extensions so two models do not stay loaded in VRAM at once.

### Where to find logs when asking for help
Open **Settings → Logs** inside Modly to inspect recent errors before opening a GitHub issue or asking in the [Discord server](https://discord.gg/BvjDCvS3yr). Sharing your GPU model, VRAM, system RAM, OS, extension name, and the error line from **Settings → Logs** helps maintainers diagnose issues quickly.
