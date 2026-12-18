import React from 'react';
import Container from '@cloudscape-design/components/container';
import Header from '@cloudscape-design/components/header';
import ColumnLayout from '@cloudscape-design/components/column-layout';
import Box from '@cloudscape-design/components/box';
import SpaceBetween from '@cloudscape-design/components/space-between';
import Button from '@cloudscape-design/components/button';

export interface SummaryField {
  label: string;
  value: React.ReactNode;
}

export interface SummarySection {
  title: string;
  stepIndex?: number;
  fields: SummaryField[];
}

export interface ConfigurationSummaryProps {
  sections: SummarySection[];
  onEditStep?: (stepIndex: number) => void;
  columns?: 2 | 3 | 4;
}

export const ConfigurationSummary: React.FC<ConfigurationSummaryProps> = ({
  sections,
  onEditStep,
  columns = 2,
}) => {
  return (
    <SpaceBetween size="m">
      {sections.map((section) => (
        <Container
          key={section.title}
          header={
            <Header
              variant="h3"
              actions={
                section.stepIndex !== undefined && onEditStep ? (
                  <Button
                    variant="normal"
                    onClick={() => onEditStep(section.stepIndex!)}
                  >
                    Edit
                  </Button>
                ) : undefined
              }
            >
              {section.title}
            </Header>
          }
        >
          <ColumnLayout columns={columns} variant="text-grid">
            {section.fields.map((field) => (
              <div key={field.label}>
                <Box variant="awsui-key-label">{field.label}</Box>
                <div>{field.value ?? '—'}</div>
              </div>
            ))}
          </ColumnLayout>
        </Container>
      ))}
    </SpaceBetween>
  );
};
