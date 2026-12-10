declare module "electron" {
  export interface NativeImage {
    toJPEG(quality: number): Uint8Array;
    toPNG(): Uint8Array;
  }

  export interface BrowserWindow {
    readonly id: number;
  }

  export interface WebContents {
    loadURL(url: string): Promise<void>;
    reload(): void;
    reloadIgnoringCache(): void;
    getURL(): string;
    isDestroyed(): boolean;
    executeJavaScript<T = unknown>(code: string, userGesture?: boolean): Promise<T>;
    on(event: "did-start-loading" | "did-finish-load", listener: () => void): this;
    on(
      event: "did-fail-load",
      listener: (
        event: unknown,
        errorCode: number,
        errorDescription: string,
        validatedURL: string,
        isMainFrame: boolean,
      ) => void,
    ): this;
    on(event: "did-navigate" | "did-navigate-in-page", listener: (event: unknown, url: string) => void): this;
    destroy?: () => void;
    close?: () => void;
  }

  export class WebContentsView {
    constructor(options?: {
      webPreferences?: {
        contextIsolation?: boolean;
        nodeIntegration?: boolean;
        sandbox?: boolean;
        backgroundThrottling?: boolean;
      };
    });
    readonly webContents: WebContents;
  }
}
