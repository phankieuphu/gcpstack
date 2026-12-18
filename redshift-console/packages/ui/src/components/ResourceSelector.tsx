import React from 'react';
import Select, { type SelectProps } from '@cloudscape-design/components/select';
import Multiselect, {
  type MultiselectProps,
} from '@cloudscape-design/components/multiselect';
import FormField from '@cloudscape-design/components/form-field';

export interface ResourceOption {
  value: string;
  label: string;
  description?: string;
  tags?: string[];
  disabled?: boolean;
}

/**
 * Incremental (cursor-based) loading. When provided, the selector reports `pending` while more
 * pages exist, requests the next page when the user reaches the end of the list, and forwards the
 * filter text for server-side search instead of filtering only the loaded options.
 */
export interface ResourceSelectorPagination {
  hasMore: boolean;
  loadingMore?: boolean;
  onLoadMore: () => void;
  onFilterChange?: (text: string) => void;
}

export interface SingleResourceSelectorProps {
  multiple?: false;
  label: string;
  description?: string;
  constraintText?: string;
  errorText?: string;
  placeholder?: string;
  options: ResourceOption[];
  value?: string;
  onChange: (value: string) => void;
  loading?: boolean;
  error?: boolean;
  disabled?: boolean;
  emptyText?: string;
  pagination?: ResourceSelectorPagination;
}

export interface MultiResourceSelectorProps {
  multiple: true;
  label: string;
  description?: string;
  constraintText?: string;
  errorText?: string;
  placeholder?: string;
  options: ResourceOption[];
  values: string[];
  onChange: (values: string[]) => void;
  loading?: boolean;
  error?: boolean;
  disabled?: boolean;
  emptyText?: string;
  pagination?: ResourceSelectorPagination;
}

export type ResourceSelectorProps =
  | SingleResourceSelectorProps
  | MultiResourceSelectorProps;

export const ResourceSelector: React.FC<ResourceSelectorProps> = (props) => {
  const { pagination } = props;
  const statusType = props.loading || pagination?.loadingMore
    ? 'loading'
    : props.error
      ? 'error'
      : pagination?.hasMore
        ? 'pending'
        : 'finished';
  const paginationProps = pagination
    ? {
        filteringType: (pagination.onFilterChange ? 'manual' : 'auto') as 'manual' | 'auto',
        finishedText: 'End of results',
        onLoadItems: ({ detail }: { detail: { firstPage: boolean; filteringText: string } }) => {
          if (detail.firstPage && pagination.onFilterChange) pagination.onFilterChange(detail.filteringText);
          else if (!detail.firstPage) pagination.onLoadMore();
        },
      }
    : { filteringType: 'auto' as const };

  if (props.multiple) {
    // Selected values stay visible even when they are outside the currently loaded pages.
    const selectedOptions: MultiselectProps.Option[] = props.values.map(
      (v) => props.options.find((opt) => opt.value === v) ?? { value: v, label: v },
    );

    return (
      <FormField
        label={props.label}
        description={props.description}
        constraintText={props.constraintText}
        errorText={props.errorText}
      >
        <Multiselect
          selectedOptions={selectedOptions}
          options={props.options}
          placeholder={props.placeholder ?? `Select ${props.label.toLowerCase()}`}
          {...paginationProps}
          filteringAriaLabel={`Filter ${props.label.toLowerCase()}`}
          deselectAriaLabel={(option) => `Remove ${option.label ?? option.value ?? ''}`}
          i18nStrings={{ tokenLimitShowMore: 'Show more', tokenLimitShowFewer: 'Show fewer' }}
          statusType={statusType}
          loadingText={`Loading ${props.label.toLowerCase()}...`}
          errorText={`Failed to load ${props.label.toLowerCase()}`}
          empty={props.emptyText ?? 'No options available'}
          disabled={props.disabled}
          invalid={Boolean(props.errorText)}
          onChange={({ detail }) =>
            props.onChange(
              detail.selectedOptions
                .map((o) => o.value)
                .filter((v): v is string => Boolean(v)),
            )
          }
        />
      </FormField>
    );
  }

  const selectedOption: SelectProps.Option | null = props.value
    ? props.options.find((opt) => opt.value === props.value) ?? { value: props.value, label: props.value }
    : null;

  return (
    <FormField
      label={props.label}
      description={props.description}
      constraintText={props.constraintText}
      errorText={props.errorText}
    >
      <Select
        selectedOption={selectedOption}
        options={props.options}
        placeholder={props.placeholder ?? `Select ${props.label.toLowerCase()}`}
        {...paginationProps}
        statusType={statusType}
        loadingText={`Loading ${props.label.toLowerCase()}...`}
        errorText={`Failed to load ${props.label.toLowerCase()}`}
        empty={props.emptyText ?? 'No options available'}
        disabled={props.disabled}
        invalid={Boolean(props.errorText)}
        onChange={({ detail }) => {
          if (detail.selectedOption.value !== undefined) {
            props.onChange(detail.selectedOption.value);
          }
        }}
      />
    </FormField>
  );
};
