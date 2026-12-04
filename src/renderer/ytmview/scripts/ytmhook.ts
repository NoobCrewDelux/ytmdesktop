export class YTMHook {
  private _ytmStateStore;
  private _ytmPlayerController;
  public get ytmStateStore(): any {
    return this._ytmStateStore;
  }
  public get ytmPlayerController(): any {
    return this._ytmPlayerController;
  }

  public init() {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const self = this;

    // This hook is designed to capture addProvider calls which contain the dependency injection into elements within YTM
    //
    // Performance: YTM calls Map.prototype.set constantly (rendering, scrolling, list virtualization), so the wrapper is only
    // installed until both providers have been registered. After that the native implementation is restored.
    const mapSet = Map.prototype.set;
    const descriptor = Object.getOwnPropertyDescriptor(Map.prototype, "set")!;
    let foundPlayerController = false;
    let foundStateStore = false;
    const restoreIfDone = () => {
      if (foundPlayerController && foundStateStore) {
        Object.defineProperty(Map.prototype, "set", descriptor);
      }
    };
    Object.defineProperty(Map.prototype, "set", {
      configurable: true,
      writable: true,
      value: function (key, value) {
        // Fast path: injection tokens are objects/functions, never primitives
        if (key === null || (typeof key !== "object" && typeof key !== "function")) {
          return mapSet.call(this, key, value);
        }

        if (key.name && key.name === "PLAYER_CONTROLLER_TOKEN") {
          if (value.useClass) {
            const OriginalClass = value.useClass;

            value.useClass = new Proxy(OriginalClass, {
              construct(target, args, newTarget) {
                const instance = Reflect.construct(target, args, newTarget);
                self._ytmPlayerController = instance;
                foundPlayerController = true;
                restoreIfDone();
                return instance;
              },
              get(target, prop, receiver) {
                return Reflect.get(target, prop, receiver);
              }
            });
          }
        }

        if (key.name && key.name === "STATE_STORE_TOKEN") {
          if (value.useFactory) {
            const originalFactory = value.useFactory;

            value.useFactory = new Proxy(originalFactory, {
              apply(target, thisArg, args) {
                const instance = Reflect.apply(target, thisArg, args);
                self._ytmStateStore = instance;
                foundStateStore = true;
                restoreIfDone();
                return instance;
              }
            });
          }
        }

        return mapSet.call(this, key, value);
      }
    });
  }

  public async ready(): Promise<void> {
    if (this._ytmStateStore && this._ytmPlayerController) return Promise.resolve();

    return new Promise<void>(resolve => {
      const interval = setInterval(() => {
        if (this._ytmStateStore && this._ytmPlayerController) {
          resolve();
          clearInterval(interval);
        }
      }, 25);
    });
  }
}

export default new YTMHook();
