import React, { Suspense, lazy, useRef } from 'react';
import Box from '@cloudscape-design/components/box';

const MonacoEditor = lazy(async () => {
  const [{ default: Editor, loader }, { monaco }] = await Promise.all([
    import('@monaco-editor/react'),
    import('./monacoSetup'),
  ]);
  // Use the bundled Monaco rather than the loader's default public CDN.
  loader.config({ monaco });
  return { default: Editor };
});

export interface SqlEditorProps {
  value: string;
  onChange: (value: string) => void;
  onExecute?: () => void;
  readOnly?: boolean;
  height?: string | number;
  fontSize?: number;
  ariaLabel?: string;
  usePlainTextarea?: boolean;
}

const isTestEnvironment =
  typeof process !== 'undefined' &&
  (process.env.VITEST === 'true' || process.env.NODE_ENV === 'test');

export const SqlEditor: React.FC<SqlEditorProps> = ({
  value,
  onChange,
  onExecute,
  readOnly = false,
  height = 280,
  fontSize = 14,
  ariaLabel = 'SQL query editor',
  usePlainTextarea = false,
}) => {
  const onExecuteRef = useRef(onExecute);
  onExecuteRef.current = onExecute;
  const handleKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter' && onExecute) {
      event.preventDefault();
      onExecute();
    }
  };

  const fallbackTextarea = (
    <textarea
      aria-label={ariaLabel}
      value={value}
      readOnly={readOnly}
      onChange={(e) => onChange(e.target.value)}
      onKeyDown={handleKeyDown}
      spellCheck={false}
      style={{
        width: '100%',
        height: typeof height === 'number' ? `${height}px` : height,
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
        fontSize,
        lineHeight: 1.5,
        padding: 12,
        border: '1px solid #7d8998',
        borderRadius: 8,
        boxSizing: 'border-box',
        resize: 'vertical',
      }}
    />
  );

  if (usePlainTextarea || isTestEnvironment) {
    return (
      <div>
        {fallbackTextarea}
        <Box fontSize="body-s" color="text-body-secondary" margin={{ top: 'xxs' }}>
          Shortcut: Ctrl+Enter (or Cmd+Enter) to execute SQL.
        </Box>
      </div>
    );
  }

  return (
    <div
      style={{
        border: '1px solid #d5dbdb',
        borderRadius: 8,
        overflow: 'hidden',
      }}
    >
      <Suspense fallback={fallbackTextarea}>
        <MonacoEditor
          height={height}
          defaultLanguage="sql"
          value={value}
          onChange={(next) => onChange(next ?? '')}
          options={{
            readOnly,
            fontSize,
            minimap: { enabled: false },
            scrollBeyondLastLine: false,
            wordWrap: 'on',
            automaticLayout: true,
            ariaLabel,
            // WCAG 2.1.2 (no keyboard trap): Tab/Shift+Tab move focus out of the editor.
            // Ctrl+M (Monaco's built-in toggle) switches Tab to insert indentation instead.
            tabFocusMode: true,
          }}
          onMount={(editor, monaco) => {
            // Registered once; call through a ref so the shortcut always uses the current
            // handler (workgroup, database and SQL chosen after the editor mounted).
            editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.Enter, () =>
              onExecuteRef.current?.(),
            );
          }}
        />
      </Suspense>
      <Box fontSize="body-s" color="text-body-secondary" padding={{ horizontal: 's', vertical: 'xxs' }}>
        Ctrl+Enter (Cmd+Enter) runs the query. Tab moves focus out of the editor; Ctrl+M toggles
        Tab indentation.
      </Box>
    </div>
  );
};
