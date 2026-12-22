import { describe, expect, it } from 'vitest';
import { useSchemaStore } from '../src/store/store';
import { buildDiagramElements } from '../src/ui/DiagramCanvas';
import type { SchemaPatchOperation } from '../src/model/types';

// Regression: an applied AI patch (6 tables, 5 relations) was persisted but
// did not appear in the diagram until a page refresh, because nodes/edges
// were only built after the async ELK layout finished. The diagram elements
// must now be buildable synchronously from the updated schema.
describe('diagram reflects applied patch immediately', () => {
  it('store and diagram elements show 6 tables and 5 relations without reload', () => {
    useSchemaStore.setState({
      activeProjectId: 'sync-test',
      schema: { version: 1, id: 'sync-test', name: 'Sync test', entities: [], relationships: [], specializations: [], subjectAreas: [], notes: [] },
      past: [],
      future: [],
      patchReview: null,
      lastError: null,
    });
    const before = useSchemaStore.getState().schema;

    const operations: SchemaPatchOperation[] = [
      ...Array.from({ length: 6 }, (_, i) => ({
        op: 'entity.add' as const,
        entity: { id: `t${i}`, name: `Table ${i}`, kind: 'strong' as const, attributes: [], notes: '' },
      })),
      ...Array.from({ length: 5 }, (_, i) => ({
        op: 'relationship.add' as const,
        relationship: {
          id: `r${i}`, from: `t${i}`, to: `t${i + 1}`,
          fromCardinality: '1' as const, toCardinality: '0..N' as const,
          identifying: false, participation: 'partial' as const, label: `rel ${i}`,
          attributes: [], onDelete: 'NO ACTION' as const, onUpdate: 'NO ACTION' as const, notes: '',
        },
      })),
    ];
    useSchemaStore.getState().applyOperations(operations);

    const schema = useSchemaStore.getState().schema;
    expect(schema).not.toBe(before);
    expect(schema.entities).toHaveLength(6);
    expect(schema.relationships).toHaveLength(5);
    expect(useSchemaStore.getState().lastError).toBeNull();

    const { nodes, edges } = buildDiagramElements(
      { entities: schema.entities, relationships: schema.relationships, specializations: schema.specializations },
      {},
      {
        compact: false,
        expandedIds: new Set(),
        lockedIds: new Set(),
        locale: 'en',
        onToggleExpanded: () => undefined,
        onHoverRelationship: () => undefined,
        onEditRelationshipLabel: () => undefined,
      },
    );
    expect(nodes).toHaveLength(6);
    expect(edges).toHaveLength(5);
    expect(new Set(nodes.map((node) => `${node.position.x},${node.position.y}`)).size).toBe(6);
  });
});
