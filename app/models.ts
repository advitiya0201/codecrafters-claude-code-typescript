export type Diagnostic = {
  range: {
    start: {
      line: number;
      character: number;
    };
    end: {
      line: number;
      character: number;
    };
  };
  severity?: number;
  message: string;
  source?: string;
  code?: string | number;
};

export type PublishDiagnosticsParams = {
  uri: string;
  version?: number;
  diagnostics: Diagnostic[];
};

export type LSPNotification = {
  method: string;
  params: PublishDiagnosticsParams;
};

export type NotificationsResponse = {
  cursor: number;
  notifications: LSPNotification[];
};

export type DiagnosticState = {
  cursor: number;
  current: Map<string, Diagnostic[]>;
  shown: Map<string, Set<string>>;
};