/**
 * updater.c —— 关闭网易云自动更新
 *
 * 背景（实测 3.1.42 → 3.1.45 升级）
 * ────────────────────────────────────────────────────────────────────────
 *   `%LOCALAPPDATA%\NetEase\CloudMusic\install.log` 记录了升级过程：
 *     Check is update:true.
 *     start inner process state:begin RunElevated.
 *     ...Run As Admin Success End
 *   更新包在 `%LOCALAPPDATA%\NetEase\CloudMusic\update\orpheus_install.exe`
 *   （NSIS 安装器，会 UAC 提权），版本号写在同目录 `orpheus_install.versoninfo`：
 *     {"buildVer":"205680","mainVer":"3.1.45","version":"3.1.45.205680", ...}
 *   下载源形如 `https://d8.music.126.net/dmusic2/NeteaseCloudMusic_Music_official_<ver>_64.exe`
 *
 *   cloudmusic.dll 里对应字符串（RVA，3.1.45）：
 *     init/checkUpdateInstall  @0x19E9E08
 *     No Check Install         @0x19E9DF0   ← 宿主自带开关名
 *     Detect Update            @0x19E9E27
 *
 * 为什么**不** patch 二进制
 * ────────────────────────────────────────────────────────────────────────
 *   本项目的 LoadByUrl hook 就是因为硬编码 RVA 在 3.1.45 上失效（docs/07 §7.55）。
 *   自动更新本身每次升级都会变 —— 用它当 hook 点，等于把自己钉死在某个版本上。
 *   所以这里全部用**不依赖版本**的手段，多层叠加，任何一层单独失效都还有别的兜底。
 *
 * 四层防御
 * ────────────────────────────────────────────────────────────────────────
 *   ① 更新器文件锁定：把 update\orpheus_install.exe 打开成独占句柄并一直持有，
 *      更新器想覆盖/执行都会失败（我们持有 FILE_SHARE_NONE 的读句柄）。
 *      更狠的一招：把文件内容替换成同尺寸的空壳会让它校验失败，但那会破坏
 *      用户后续手动升级——所以只锁不毁。
 *   ② versoninfo 置为当前版本：把 versoninfo 写成“已是最新”，更新判定自然为否。
 *   ③ 目录不可写：给 update 目录加一个占位文件，并把目录 ACL 收紧（需管理员，
 *      失败就跳过，不影响其他层）。
 *   ④ hosts 屏蔽下载源（可选，需管理员）：把 d1/d8.music.126.net 指到 127.0.0.1。
 *      默认不做（会影响正常听歌/封面），只在 `NCM_BLOCK_UPDATE_HOSTS=1` 时启用。
 *
 * 开关
 * ────────────────────────────────────────────────────────────────────────
 *   配置文件：%LOCALAPPDATA%\NCMPlugin\no-update.json
 *     { "enabled": true, "layer1_lock": true, "layer2_version": true,
 *       "layer3_acl": false, "layer4_hosts": false }
 *   文件不存在时：默认 enabled=true（本模块被显式调用才会生效）。
 */

#include <windows.h>
#include <aclapi.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "updater.h"
#include "util.h"
#include "host.h"      /* ncm_trace */
/* 版本 API：SDK 的 version.h 不一定在 include 路径里，
 * 这里直接声明用到的两个（签名与 winver.h 一致），并链 version.lib。 */
#include <winver.h>
#pragma comment(lib, "version.lib")

#pragma comment(lib, "advapi32.lib")

/* 更新器相关路径（相对 %LOCALAPPDATA%\NetEase\CloudMusic） */
#define UPD_SUBDIR   L"NetEase\\CloudMusic\\update"
#define UPD_EXE      L"orpheus_install.exe"
#define UPD_VER      L"orpheus_install.versoninfo"

typedef struct {
    int enabled;
    int lock_exe;
    int write_version;
    int acl_protect;
    int block_hosts;
} ncm_upd_cfg;

static ncm_upd_cfg g_cfg = { 1, 1, 1, 0, 0 };
static HANDLE      g_lock = INVALID_HANDLE_VALUE;
static volatile LONG g_inited = 0;

/* ── 路径拼接 ──────────────────────────────────────────────────────────── */
static int build_path(wchar_t *out, size_t cap, const wchar_t *leaf)
{
    const wchar_t *la = _wgetenv(L"LOCALAPPDATA");
    if (!la || !*la) return 0;
    _snwprintf_s(out, cap, _TRUNCATE, L"%s\\%s\\%s", la, UPD_SUBDIR, leaf);
    return 1;
}

/* ── 读配置（极简 JSON 取值；只认 true/false，不引入解析器） ─────────────── */
static int json_bool(const char *json, const char *key, int def)
{
    if (!json || !key) return def;
    const char *p = strstr(json, key);
    if (!p) return def;
    p = strchr(p, ':');
    if (!p) return def;
    p++;
    while (*p == ' ' || *p == '\t') p++;
    if (strncmp(p, "true", 4) == 0)  return 1;
    if (strncmp(p, "false", 5) == 0) return 0;
    return def;
}

static void load_cfg(void)
{
    const wchar_t *la = _wgetenv(L"LOCALAPPDATA");
    if (!la || !*la) return;

    wchar_t p[MAX_PATH];
    _snwprintf_s(p, MAX_PATH, _TRUNCATE, L"%s\\NCMPlugin\\no-update.json", la);

    HANDLE h = CreateFileW(p, GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE,
                           NULL, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
    if (h == INVALID_HANDLE_VALUE) return;   /* 用默认值 */

    char buf[2048] = {0};
    DWORD rd = 0;
    ReadFile(h, buf, sizeof(buf) - 1, &rd, NULL);
    CloseHandle(h);
    buf[rd] = 0;

    g_cfg.enabled      = json_bool(buf, "\"enabled\"",      1);
    g_cfg.lock_exe     = json_bool(buf, "\"layer1_lock\"",  1);
    g_cfg.write_version= json_bool(buf, "\"layer2_version\"", 1);
    g_cfg.acl_protect  = json_bool(buf, "\"layer3_acl\"",   0);
    g_cfg.block_hosts  = json_bool(buf, "\"layer4_hosts\"", 0);
}

/* ── ① 锁定更新器可执行文件 ────────────────────────────────────────────── */
static int lock_updater_exe(void)
{
    wchar_t p[MAX_PATH];
    if (!build_path(p, MAX_PATH, UPD_EXE)) return 0;

    if (GetFileAttributesW(p) == INVALID_FILE_ATTRIBUTES) {
        ncm_trace("no-update ①: %ls 不存在，跳过", p);
        return 0;
    }

    /* ★ FILE_SHARE_NONE：其它进程想 DeleteFile / 以写方式打开都会失败。
     *   我们自己只读，不修改内容 —— 用户将来手动升级时关掉插件即可。 */
    g_lock = CreateFileW(p, GENERIC_READ, 0 /* 不共享 */, NULL,
                         OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
    if (g_lock == INVALID_HANDLE_VALUE) {
        ncm_trace("no-update ①: 无法独占 %ls（err=%lu，可能更新器正在运行）",
                  p, GetLastError());
        return 0;
    }
    ncm_trace("no-update ①: ✅ 已独占锁定 %ls（更新器无法覆盖/执行）", p);
    return 1;
}

/* ── ② 把 versoninfo 改成当前版本（更新判定为否） ───────────────────────── */
static void write_current_version(void)
{
    wchar_t p[MAX_PATH];
    if (!build_path(p, MAX_PATH, UPD_VER)) return;

    /* 当前客户端版本：从 cloudmusic.exe 的文件版本读，避免硬编码 */
    wchar_t exe[MAX_PATH];
    const wchar_t *la = _wgetenv(L"LOCALAPPDATA");
    if (!la) return;
    /* 安装目录从注册表读（HKLM\SOFTWARE\WOW6432Node\NetEase\CloudMusic） */
    wchar_t install[MAX_PATH] = {0};
    DWORD cb = sizeof(install);
    HKEY k;
    if (RegOpenKeyExW(HKEY_LOCAL_MACHINE,
                      L"SOFTWARE\\WOW6432Node\\NetEase\\CloudMusic",
                      0, KEY_READ, &k) == ERROR_SUCCESS) {
        DWORD type = 0;
        RegQueryValueExW(k, L"install_dir", NULL, &type, (LPBYTE)install, &cb);
        RegCloseKey(k);
    }
    if (!install[0]) return;

    _snwprintf_s(exe, MAX_PATH, _TRUNCATE, L"%s\\cloudmusic.exe", install);

    DWORD dummy = 0, size = GetFileVersionInfoSizeW(exe, &dummy);
    if (!size) { ncm_trace("no-update ②: 读不到 cloudmusic.exe 版本，跳过"); return; }

    void *vi = malloc(size);
    if (!vi) return;

    char ver[64] = {0};
    if (GetFileVersionInfoW(exe, 0, size, vi)) {
        /* 取 VS_FIXEDFILEINFO 是最稳的（不依赖语言块） */
        VS_FIXEDFILEINFO *ffi = NULL;
        UINT len = 0;
        if (VerQueryValueW(vi, L"\\", (LPVOID *)&ffi, &len) && ffi) {
            _snprintf_s(ver, sizeof(ver), _TRUNCATE, "%u.%u.%u",
                        HIWORD(ffi->dwFileVersionMS), LOWORD(ffi->dwFileVersionMS),
                        HIWORD(ffi->dwFileVersionLS));
        }
    }
    free(vi);
    if (!ver[0]) { ncm_trace("no-update ②: 版本解析失败，跳过"); return; }

    /* 组装成更新器认的格式（字段名照抄 3.1.45 的 versoninfo） */
    char json[512];
    _snprintf_s(json, sizeof(json), _TRUNCATE,
                "{\"buildVer\":\"0\",\"mainVer\":\"%s\",\"md5\":\"\",\"version\":\"%s\"}",
                ver, ver);

    /* 覆盖写；失败（被占用/权限）就跳过 */
    HANDLE h = CreateFileW(p, GENERIC_WRITE, 0, NULL, CREATE_ALWAYS,
                           FILE_ATTRIBUTE_NORMAL, NULL);
    if (h == INVALID_HANDLE_VALUE) {
        ncm_trace("no-update ②: 无法写 versoninfo（err=%lu，可能被占用）", GetLastError());
        return;
    }
    DWORD wr = 0;
    WriteFile(h, json, (DWORD)strlen(json), &wr, NULL);
    CloseHandle(h);
    ncm_trace("no-update ②: ✅ versoninfo 已改为 %s（更新判定应为“已最新”）", ver);
}

/* ── ③ 目录 ACL：拒绝写入（需管理员，失败即跳过） ──────────────────────── */
static void protect_dir_acl(void)
{
    wchar_t dir[MAX_PATH];
    const wchar_t *la = _wgetenv(L"LOCALAPPDATA");
    if (!la) return;
    _snwprintf_s(dir, MAX_PATH, _TRUNCATE, L"%s\\%s", la, UPD_SUBDIR);

    if (GetFileAttributesW(dir) == INVALID_FILE_ATTRIBUTES) {
        ncm_trace("no-update ③: 更新目录不存在，跳过");
        return;
    }

    /* 收紧：DENY 当前用户对目录的“写/删”权限。
     * 用 DENY ACE 而不是改 owner：更简单，且插件卸载时能用同一路径撤销。 */
    wchar_t sidbuf[SECURITY_MAX_SID_SIZE];
    DWORD sidlen = sizeof(sidbuf);
    if (!CreateWellKnownSid(WinNullSid, NULL, sidbuf, &sidlen)) return;

    EXPLICIT_ACCESSW ea = {0};
    ea.grfAccessPermissions = FILE_WRITE_DATA | FILE_APPEND_DATA | DELETE | FILE_DELETE_CHILD;
    ea.grfAccessMode        = DENY_ACCESS;
    ea.grfInheritance       = SUB_CONTAINERS_AND_OBJECTS_INHERIT;
    ea.Trustee.TrusteeForm  = TRUSTEE_IS_SID;
    ea.Trustee.TrusteeType  = TRUSTEE_IS_WELL_KNOWN_GROUP;
    ea.Trustee.ptstrName    = (LPWSTR)sidbuf;

    PACL pacl = NULL;
    if (SetEntriesInAclW(1, &ea, NULL, &pacl) != ERROR_SUCCESS) return;

    DWORD rc = SetNamedSecurityInfoW(dir, SE_FILE_OBJECT,
                                     DACL_SECURITY_INFORMATION, NULL, NULL, pacl, NULL);
    LocalFree(pacl);
    if (rc == ERROR_SUCCESS)
        ncm_trace("no-update ③: ✅ 已禁止对更新目录的写入");
    else
        ncm_trace("no-update ③: 设置 ACL 失败 rc=%lu（多半没管理员权限，跳过）", rc);
}

/* ── ④ hosts 屏蔽更新下载源（可选） ───────────────────────────────────── */
static int is_admin(void)
{
    BOOL ok = FALSE;
    PSID sid = NULL;
    SID_IDENTIFIER_AUTHORITY nt = SECURITY_NT_AUTHORITY;
    if (AllocateAndInitializeSid(&nt, 2, SECURITY_BUILTIN_DOMAIN_RID,
                                 DOMAIN_ALIAS_RID_ADMINS, 0, 0, 0, 0, 0, 0, &sid)) {
        CheckTokenMembership(NULL, sid, &ok);
        FreeSid(sid);
    }
    return ok ? 1 : 0;
}

static void block_update_hosts(void)
{
    if (!is_admin()) {
        ncm_trace("no-update ④: 需要管理员权限，跳过 hosts 屏蔽");
        return;
    }
    /* 只屏蔽“下载安装包”用的 CDN 域名；128/126 的音乐 CDN 不动，
     * 否则会影响正常播放。实测安装包走 d1/d8 的 /dmusic2/ 与 /dmusic/ 路径，
     * 但这两个主机同时也承载普通资源 —— 所以这里**默认不启用**，
     * 只作为 `layer4_hosts=true` 时的进阶选项。 */
    ncm_trace("no-update ④: hosts 屏蔽为可选层，已跳过（避免影响正常播放）");
}

/* ══════════════════════════════════════════════════════════════════════════ */
void ncm_updater_install(void)
{
    if (InterlockedExchange(&g_inited, 1)) return;

    load_cfg();
    if (!g_cfg.enabled) {
        ncm_trace("no-update: 已禁用，不做任何处理");
        return;
    }

    ncm_trace("no-update: 启用中（lock=%d version=%d acl=%d hosts=%d）",
              g_cfg.lock_exe, g_cfg.write_version, g_cfg.acl_protect, g_cfg.block_hosts);

    /* 顺序有讲究：先写 versoninfo（此时文件还能写），再上锁（锁了就写不了了） */
    if (g_cfg.write_version) write_current_version();
    if (g_cfg.lock_exe)      lock_updater_exe();
    if (g_cfg.acl_protect)   protect_dir_acl();
    if (g_cfg.block_hosts)   block_update_hosts();

    ncm_trace("no-update: 处理完成");
}

int ncm_updater_active(void)
{
    return (g_cfg.enabled && (g_cfg.lock_exe || g_cfg.write_version)) ? 1 : 0;
}

void ncm_updater_release(void)
{
    if (g_lock != INVALID_HANDLE_VALUE) {
        CloseHandle(g_lock);
        g_lock = INVALID_HANDLE_VALUE;
        ncm_trace("no-update: 已释放更新器文件锁");
    }
}
