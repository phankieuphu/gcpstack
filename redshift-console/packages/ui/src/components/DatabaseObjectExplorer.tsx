import React, { useState } from 'react';
import Container from '@cloudscape-design/components/container';
import Header from '@cloudscape-design/components/header';
import SpaceBetween from '@cloudscape-design/components/space-between';
import Button from '@cloudscape-design/components/button';
import Box from '@cloudscape-design/components/box';
import Spinner from '@cloudscape-design/components/spinner';
import Badge from '@cloudscape-design/components/badge';
import type { CatalogNode } from '@redshift-console/api-client';

export interface DatabaseObjectExplorerProps {
  rootNodes: CatalogNode[];
  childrenByParentId: Record<string, CatalogNode[]>;
  loadingParentIds?: Record<string, boolean>;
  loadingRoot?: boolean;
  onExpandNode: (node: CatalogNode) => void;
  onSelectObject?: (node: CatalogNode) => void;
  onRefresh?: () => void;
}

const NODE_BADGE: Record<CatalogNode['type'], string> = {
  DATABASE: 'DB',
  SCHEMA: 'SCH',
  TABLE: 'TBL',
  VIEW: 'VIEW',
  COLUMN: 'COL',
};

export const DatabaseObjectExplorer: React.FC<DatabaseObjectExplorerProps> = ({
  rootNodes,
  childrenByParentId,
  loadingParentIds = {},
  loadingRoot = false,
  onExpandNode,
  onSelectObject,
  onRefresh,
}) => {
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});

  const toggleNode = (node: CatalogNode) => {
    const nextExpanded = !expanded[node.id];
    setExpanded((prev) => ({ ...prev, [node.id]: nextExpanded }));
    if (nextExpanded && !childrenByParentId[node.id]) {
      onExpandNode(node);
    }
  };

  const renderNodes = (nodes: CatalogNode[], depth: number) => (
    <ul
      role={depth === 0 ? 'tree' : 'group'}
      aria-label={depth === 0 ? 'Database object explorer' : undefined}
      style={{
        listStyle: 'none',
        margin: 0,
        paddingLeft: depth === 0 ? 0 : 16,
      }}
    >
      {nodes.map((node) => {
        const isExpanded = Boolean(expanded[node.id]);
        const isLoading = Boolean(loadingParentIds[node.id]);
        const children = childrenByParentId[node.id] ?? [];
        const canExpand = node.hasChildren ?? node.type !== 'COLUMN';

        return (
          <li
            key={node.id}
            role="treeitem"
            aria-expanded={canExpand ? isExpanded : undefined}
            style={{ padding: '4px 0' }}
          >
            <SpaceBetween direction="horizontal" size="xxs" alignItems="center">
              {canExpand ? (
                <Button
                  variant="inline-icon"
                  iconName={isExpanded ? 'caret-down-filled' : 'caret-right-filled'}
                  ariaLabel={`${isExpanded ? 'Collapse' : 'Expand'} ${node.name}`}
                  onClick={() => toggleNode(node)}
                />
              ) : (
                <span style={{ display: 'inline-block', width: 24 }} />
              )}
              <Badge color="grey">{NODE_BADGE[node.type]}</Badge>
              <button
                type="button"
                onClick={() => onSelectObject?.(node)}
                style={{
                  background: 'none',
                  border: 'none',
                  padding: '2px 4px',
                  cursor: 'pointer',
                  textAlign: 'left',
                  fontSize: 13,
                  color: 'inherit',
                }}
              >
                {node.name}
                {node.dataType ? ` (${node.dataType})` : ''}
              </button>
              {isLoading && <Spinner size="normal" />}
            </SpaceBetween>
            {isExpanded && children.length > 0 && renderNodes(children, depth + 1)}
            {isExpanded && !isLoading && children.length === 0 && (
              <Box
                padding={{ left: 'xl' }}
                fontSize="body-s"
                color="text-body-secondary"
              >
                No objects
              </Box>
            )}
          </li>
        );
      })}
    </ul>
  );

  return (
    <Container
      header={
        <Header
          variant="h3"
          actions={
            onRefresh ? (
              <Button
                iconName="refresh"
                ariaLabel="Refresh database catalog"
                onClick={onRefresh}
              />
            ) : undefined
          }
        >
          Object explorer
        </Header>
      }
    >
      {loadingRoot ? (
        <SpaceBetween direction="horizontal" size="xs" alignItems="center">
          <Spinner />
          <span>Loading catalog...</span>
        </SpaceBetween>
      ) : rootNodes.length === 0 ? (
        <Box color="text-body-secondary">
          Select a workgroup and database to browse schemas, tables, and views.
        </Box>
      ) : (
        renderNodes(rootNodes, 0)
      )}
    </Container>
  );
};
