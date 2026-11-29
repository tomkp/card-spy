import { app, Menu, shell, type MenuItemConstructorOptions } from 'electron';

export interface MenuOptions {
  /** Left out where the app can't update itself: a development run. */
  checkForUpdates?: () => void;
  homepage: string;
  issues: string;
}

/** Electron's standard menus, with Check for Updates where each platform's users look for it. */
export function buildMenu({ checkForUpdates, homepage, issues }: MenuOptions): Menu {
  const mac = process.platform === 'darwin';
  const update: MenuItemConstructorOptions[] = checkForUpdates
    ? [{ label: 'Check for Updates…', click: checkForUpdates }]
    : [];
  const template: MenuItemConstructorOptions[] = [
    ...(mac
      ? [
          {
            label: app.name,
            submenu: [
              { role: 'about' },
              ...update,
              { type: 'separator' },
              { role: 'services' },
              { type: 'separator' },
              { role: 'hide' },
              { role: 'hideOthers' },
              { role: 'unhide' },
              { type: 'separator' },
              { role: 'quit' },
            ],
          } satisfies MenuItemConstructorOptions,
        ]
      : []),
    { role: 'fileMenu' },
    { role: 'editMenu' },
    { role: 'viewMenu' },
    { role: 'windowMenu' },
    {
      role: 'help',
      submenu: [
        { label: 'Card Spy Website', click: () => void shell.openExternal(homepage) },
        { label: 'Report an Issue', click: () => void shell.openExternal(issues) },
        ...(mac || !update.length ? [] : [{ type: 'separator' } as const, ...update]),
      ],
    },
  ];
  return Menu.buildFromTemplate(template);
}
