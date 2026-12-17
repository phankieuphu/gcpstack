import React from 'react';
import AttributeEditor from '@cloudscape-design/components/attribute-editor';
import Input from '@cloudscape-design/components/input';
import Box from '@cloudscape-design/components/box';

export interface TagItem {
  key: string;
  value: string;
}

export interface TagEditorProps {
  tags: TagItem[];
  onChange: (tags: TagItem[]) => void;
  maxTags?: number;
  disabled?: boolean;
}

export function tagsRecordToList(record?: Record<string, string>): TagItem[] {
  if (!record) return [];
  return Object.entries(record).map(([key, value]) => ({ key, value }));
}

export function tagsListToRecord(items: TagItem[]): Record<string, string> {
  const result: Record<string, string> = {};
  for (const item of items) {
    const trimmedKey = item.key.trim();
    if (trimmedKey) {
      result[trimmedKey] = item.value.trim();
    }
  }
  return result;
}

export const TagEditor: React.FC<TagEditorProps> = ({
  tags,
  onChange,
  maxTags = 50,
  disabled = false,
}) => {
  const keyCounts = new Map<string, number>();
  for (const tag of tags) {
    const k = tag.key.trim();
    if (k) {
      keyCounts.set(k, (keyCounts.get(k) ?? 0) + 1);
    }
  }

  return (
    <AttributeEditor
      items={tags}
      addButtonText="Add new tag"
      removeButtonText="Remove"
      disableAddButton={disabled || tags.length >= maxTags}
      isItemRemovable={() => !disabled}
      empty={
        <Box color="text-body-secondary">
          No tags configured. Add ownership and environment tags for cost allocation and governance.
        </Box>
      }
      onAddButtonClick={() => onChange([...tags, { key: '', value: '' }])}
      onRemoveButtonClick={({ detail }) => {
        const next = [...tags];
        next.splice(detail.itemIndex, 1);
        onChange(next);
      }}
      definition={[
        {
          label: 'Key',
          control: (item, itemIndex) => (
            <Input
              ariaLabel={`Tag key ${itemIndex + 1}`}
              value={item.key}
              placeholder="e.g. Environment"
              disabled={disabled}
              onChange={({ detail }) => {
                const next = [...tags];
                next[itemIndex] = { ...item, key: detail.value };
                onChange(next);
              }}
            />
          ),
          errorText: (item) => {
            const k = item.key.trim();
            if (!k) return 'Tag key is required';
            if (k.toLowerCase().startsWith('aws:')) {
              return 'Keys cannot start with the reserved prefix "aws:"';
            }
            if ((keyCounts.get(k) ?? 0) > 1) {
              return 'Duplicate tag key';
            }
            return undefined;
          },
        },
        {
          label: 'Value',
          control: (item, itemIndex) => (
            <Input
              ariaLabel={`Tag value ${itemIndex + 1}`}
              value={item.value}
              placeholder="e.g. production"
              disabled={disabled}
              onChange={({ detail }) => {
                const next = [...tags];
                next[itemIndex] = { ...item, value: detail.value };
                onChange(next);
              }}
            />
          ),
        },
      ]}
    />
  );
};
