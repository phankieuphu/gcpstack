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
}

export type ResourceSelectorProps =
  | SingleResourceSelectorProps
  | MultiResourceSelectorProps;

export const ResourceSelector: React.FC<ResourceSelectorProps> = (props) => {
  const statusType = props.loading
    ? 'loading'
    : props.error
      ? 'error'
      : 'finished';

  if (props.multiple) {
    const selectedOptions: MultiselectProps.Option[] = props.options.filter(
      (opt) => props.values.includes(opt.value),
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
          filteringType="auto"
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

  const selectedOption: SelectProps.Option | null =
    props.options.find((opt) => opt.value === props.value) ?? null;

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
        filteringType="auto"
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
