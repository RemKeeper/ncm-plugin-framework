/**
 * updater.h —— 关闭网易云自动更新（多层、不依赖版本）
 */
#ifndef NCM_UPDATER_H
#define NCM_UPDATER_H

/** 安装更新拦截（前台进程调用；幂等）。配置见 %LOCALAPPDATA%\NCMPlugin\no-update.json */
void ncm_updater_install(void);

/** 是否处于生效状态（用于 /host 与面板展示）。 */
int  ncm_updater_active(void);

/** 释放文件锁（卸载/关闭时调用）。 */
void ncm_updater_release(void);

#endif
