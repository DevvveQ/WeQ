export interface AccountInstanceInfo {
  configId: string;
  uin: string;
  displayName?: string;
  avatarUrl?: string;
  static?: boolean;
  mobile?: boolean;
  running: boolean;
  /** 该数据源正由本应用的另一个窗口打开（可直接唤出聚焦）。 */
  openInApp?: boolean;
  /** 同 QQ 号的另一条数据源正由本应用的另一个窗口占用。 */
  openUinInApp?: boolean;
}

export interface AccountInstanceFocusTarget {
  uin: string;
  configId?: string;
}

export interface AccountInstanceBridge {
  list(): Promise<AccountInstanceInfo[]>;
  open(configId: string): Promise<void>;
  focus?(target: AccountInstanceFocusTarget): Promise<boolean>;
  onChanged?(listener: () => void): () => void;
  newWindow(): Promise<void>;
}
