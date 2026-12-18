import React from 'react';
import HelpPanel from '@cloudscape-design/components/help-panel';
import SpaceBetween from '@cloudscape-design/components/space-between';
import Box from '@cloudscape-design/components/box';
import Link from '@cloudscape-design/components/link';

export interface ContextualHelpSection {
  heading: string;
  body: string;
}

export interface ContextualHelpLink {
  label: string;
  href: string;
  external?: boolean;
}

export interface ContextualHelpProps {
  title: string;
  summary: string;
  sections?: ContextualHelpSection[];
  links?: ContextualHelpLink[];
}

export const ContextualHelp: React.FC<ContextualHelpProps> = ({
  title,
  summary,
  sections = [],
  links = [],
}) => {
  return (
    <HelpPanel
      header={<h2>{title}</h2>}
      footer={
        links.length > 0 ? (
          <div>
            <h3>Learn more</h3>
            <ul>
              {links.map((link) => (
                <li key={link.href}>
                  <Link href={link.href} external={link.external ?? true}>
                    {link.label}
                  </Link>
                </li>
              ))}
            </ul>
          </div>
        ) : undefined
      }
    >
      <SpaceBetween size="m">
        <Box variant="p">{summary}</Box>
        {sections.map((section) => (
          <div key={section.heading}>
            <Box variant="h3">{section.heading}</Box>
            <Box variant="p">{section.body}</Box>
          </div>
        ))}
      </SpaceBetween>
    </HelpPanel>
  );
};
