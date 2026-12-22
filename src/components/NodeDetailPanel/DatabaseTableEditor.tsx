import { memo, useState } from 'react';
import { DatabaseTable, DatabaseField } from '../../types/flow';
import { BufferedInput } from '../common/BufferedInput';
import { Card, Chip } from '../ui';

interface DatabaseTableEditorProps {
  tables: DatabaseTable[];
  onTablesChange: (tables: DatabaseTable[]) => void;
}

export const DatabaseTableEditor = memo(function DatabaseTableEditor({
  tables,
  onTablesChange,
}: DatabaseTableEditorProps) {
  const [expandedTableIndices, setExpandedTableIndices] = useState<Set<number>>(new Set());
  const [fieldSearchQuery, setFieldSearchQuery] = useState<Record<number, string>>({});

  const handleAddTable = () => {
    const newTable: DatabaseTable = {
      tableName: '新数据表',
      description: '',
      sourceDatabase: '',
      sourceDatabaseUrl: '',
      fields: [],
    };
    const newTables = [...tables, newTable];
    onTablesChange(newTables);

    const newExpanded = new Set(expandedTableIndices);
    newExpanded.add(newTables.length - 1);
    setExpandedTableIndices(newExpanded);
  };

  const handleDeleteTable = (index: number, e: React.MouseEvent) => {
    e.stopPropagation();
    if (!window.confirm('确认删除此关联表吗？')) return;
    const newTables = tables.filter((_, i) => i !== index);
    onTablesChange(newTables);

    const newExpanded = new Set<number>();
    Array.from(expandedTableIndices).forEach((i) => {
      if (i < index) newExpanded.add(i);
      else if (i > index) newExpanded.add(i - 1);
    });
    setExpandedTableIndices(newExpanded);
    setFieldSearchQuery({});
  };

  const handleUpdateTable = (index: number, field: keyof DatabaseTable, value: string) => {
    const newTables = [...tables];
    newTables[index] = { ...newTables[index], [field]: value };
    onTablesChange(newTables);
  };

  const toggleTableExpanded = (index: number) => {
    const newExpanded = new Set(expandedTableIndices);
    if (newExpanded.has(index)) {
      newExpanded.delete(index);
    } else {
      newExpanded.add(index);
    }
    setExpandedTableIndices(newExpanded);
  };

  const handleAddField = (tableIndex: number) => {
    const newTables = [...tables];
    const currentFields = newTables[tableIndex].fields ? [...newTables[tableIndex].fields] : [];
    currentFields.push({
      fieldName: '',
      fieldType: 'VARCHAR',
      comment: '',
      required: false,
    });
    newTables[tableIndex] = { ...newTables[tableIndex], fields: currentFields };
    // R5：清空当前表搜索词，确保新增的空字段卡片立即可见，避免用户误重复点击
    if (fieldSearchQuery[tableIndex]) {
      setFieldSearchQuery((prev) => ({ ...prev, [tableIndex]: '' }));
    }
    onTablesChange(newTables);
  };

  const handleUpdateField = (
    tableIndex: number,
    fieldIndex: number,
    field: keyof DatabaseField,
    value: string | boolean,
  ) => {
    const newTables = [...tables];
    const nextFields = [...(newTables[tableIndex].fields || [])];
    nextFields[fieldIndex] = {
      ...nextFields[fieldIndex],
      [field]: value,
    };
    newTables[tableIndex] = { ...newTables[tableIndex], fields: nextFields };
    onTablesChange(newTables);
  };

  const handleDeleteField = (tableIndex: number, fieldIndex: number) => {
    const newTables = [...tables];
    newTables[tableIndex] = {
      ...newTables[tableIndex],
      fields: (newTables[tableIndex].fields || []).filter((_, i) => i !== fieldIndex),
    };
    onTablesChange(newTables);
  };

  return (
    <Card
      title="关联数据库表"
      extra={
        <button type="button" className="panel-btn-soft-sm" onClick={handleAddTable}>
          + 添加表
        </button>
      }
    >
      {tables.length === 0 ? (
        <div className="empty-hint">
          <div className="hint-text">暂无关联数据表</div>
        </div>
      ) : (
        <div className="table-list">
          {tables.map((table, index) => {
            const isExpanded = expandedTableIndices.has(index);
            const query = (fieldSearchQuery[index] || '').toLowerCase();
            const filteredFields = (table.fields || []).filter((field) => {
              if (!query) return true;
              return (
                (field.fieldName || '').toLowerCase().includes(query) ||
                (field.comment || '').toLowerCase().includes(query)
              );
            });

            return (
              <div key={index} className="table-card">
                <div className="table-card-header" onClick={() => toggleTableExpanded(index)}>
                  <div className="table-card-title-row">
                    <span
                      style={{
                        transform: `rotate(${isExpanded ? 90 : 0}deg)`,
                        transition: 'transform 0.15s',
                        fontSize: 11,
                        color: 'var(--text-muted, #667085)',
                        flexShrink: 0,
                      }}
                    >
                      ▶
                    </span>
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div className="table-card-name">{table.tableName || '未命名表'}</div>
                      {table.description && (
                        <div className="table-card-sub">{table.description}</div>
                      )}
                    </div>
                    <Chip>{(table.fields || []).length} 字段</Chip>
                  </div>
                  <button
                    type="button"
                    className="panel-mini-btn"
                    onClick={(e) => handleDeleteTable(index, e)}
                    title="删除表"
                    aria-label="删除表"
                  >
                    ×
                  </button>
                </div>

                {isExpanded && (
                  <div className="table-card-body">
                    <div className="panel-form-stack">
                      <BufferedInput
                        type="text"
                        className="info-input"
                        value={table.tableName || ''}
                        onCommit={(value) => handleUpdateTable(index, 'tableName', value)}
                        placeholder="表名"
                      />
                      <BufferedInput
                        type="text"
                        className="info-input"
                        value={table.description || ''}
                        onCommit={(value) => handleUpdateTable(index, 'description', value)}
                        placeholder="表描述"
                      />
                      <BufferedInput
                        type="text"
                        className="info-input"
                        value={table.sourceDatabase || ''}
                        onCommit={(value) => handleUpdateTable(index, 'sourceDatabase', value)}
                        placeholder="来源数据库"
                      />
                      <BufferedInput
                        type="text"
                        className="info-input"
                        value={table.sourceDatabaseUrl || ''}
                        onCommit={(value) => handleUpdateTable(index, 'sourceDatabaseUrl', value)}
                        placeholder="来源数据库地址"
                      />
                      <div className="info-item">
                        <span className="info-label">🔑 主键</span>
                        <BufferedInput
                          type="text"
                          className="info-input"
                          style={{ fontFamily: 'var(--font-mono)' }}
                          value={table.primaryKey || ''}
                          onCommit={(value) => handleUpdateTable(index, 'primaryKey', value)}
                          placeholder="如：id 或 user_id, order_id"
                        />
                      </div>
                      <div className="info-item">
                        <span className="info-label">🔗 外键关系</span>
                        <textarea
                          className="info-textarea"
                          style={{ fontFamily: 'var(--font-mono)', minHeight: 56 }}
                          value={table.foreignKeys || ''}
                          onChange={(e) => handleUpdateTable(index, 'foreignKeys', e.target.value)}
                          placeholder={'每行一个外键，如：\nuser_id -> users.id'}
                          rows={2}
                        />
                      </div>
                    </div>

                    {/* 字段列表（360px 窄宽紧凑卡片，替代旧 5 列挤压表格） */}
                    <div className="panel-form-stack" style={{ marginTop: 4 }}>
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: 6,
                        }}
                      >
                        <span className="info-label">
                          字段列表（{filteredFields.length}）
                        </span>
                        <button
                          type="button"
                          className="panel-mini-btn"
                          onClick={() => handleAddField(index)}
                        >
                          + 添加字段
                        </button>
                      </div>

                      {(table.fields || []).length > 0 && (
                        <input
                          type="text"
                          className="info-input"
                          value={fieldSearchQuery[index] || ''}
                          onChange={(e) =>
                            setFieldSearchQuery({
                              ...fieldSearchQuery,
                              [index]: e.target.value,
                            })
                          }
                          placeholder="搜索字段名或说明…"
                        />
                      )}

                      {filteredFields.length > 0 ? (
                        <div className="panel-form-stack">
                          {filteredFields.map((field) => {
                            const originalIndex = (table.fields || []).indexOf(field);
                            const isPrimaryKey = Boolean(
                              field.fieldName &&
                                table.primaryKey &&
                                table.primaryKey
                                  .split(',')
                                  .map((pk) => pk.trim())
                                  .includes(field.fieldName),
                            );
                            const fkLine =
                              field.fieldName && table.foreignKeys
                                ? table.foreignKeys
                                    .split('\n')
                                    .map((line) => line.trim())
                                    .find(
                                      (trimmed) =>
                                        trimmed.startsWith(field.fieldName + ' ->') ||
                                        trimmed.startsWith(field.fieldName + '->') ||
                                        trimmed === field.fieldName,
                                    )
                                : undefined;
                            const isForeignKey = Boolean(fkLine);

                            return (
                              <div key={originalIndex} className="table-field-card">
                                <div className="table-field-top">
                                  {isPrimaryKey && (
                                    <Chip tone="accent">PK</Chip>
                                  )}
                                  {isForeignKey && (
                                    <Chip>FK</Chip>
                                  )}
                                  <BufferedInput
                                    type="text"
                                    className="info-input"
                                    style={{ flex: 1.2, padding: '4px 7px', fontSize: 12.5, fontWeight: 600 }}
                                    value={field.fieldName || ''}
                                    onCommit={(value) =>
                                      handleUpdateField(index, originalIndex, 'fieldName', value)
                                    }
                                    placeholder="字段名"
                                  />
                                  <BufferedInput
                                    type="text"
                                    className="info-input"
                                    style={{
                                      flex: 1,
                                      padding: '4px 7px',
                                      fontSize: 12,
                                      fontFamily: 'var(--font-mono)',
                                    }}
                                    value={field.fieldType || ''}
                                    onCommit={(value) =>
                                      handleUpdateField(index, originalIndex, 'fieldType', value)
                                    }
                                    placeholder="类型"
                                  />
                                  <button
                                    type="button"
                                    className="panel-mini-btn"
                                    style={
                                      field.required
                                        ? {
                                            background: 'var(--danger-bg, #fef2f2)',
                                            borderColor: 'var(--danger-border, #fecaca)',
                                            color: 'var(--danger, #dc2626)',
                                          }
                                        : undefined
                                    }
                                    onClick={() =>
                                      handleUpdateField(
                                        index,
                                        originalIndex,
                                        'required',
                                        !field.required,
                                      )
                                    }
                                    title={field.required ? '必填（点击切换）' : '选填（点击切换）'}
                                  >
                                    {field.required ? '必填' : '选填'}
                                  </button>
                                  <button
                                    type="button"
                                    className="panel-mini-btn"
                                    onClick={() => handleDeleteField(index, originalIndex)}
                                    title="删除字段"
                                    aria-label="删除字段"
                                  >
                                    ×
                                  </button>
                                </div>

                                <BufferedInput
                                  type="text"
                                  className="info-input"
                                  style={{ padding: '4px 7px', fontSize: 12 }}
                                  value={field.comment || ''}
                                  onCommit={(value) =>
                                    handleUpdateField(index, originalIndex, 'comment', value)
                                  }
                                  placeholder="字段说明…"
                                />

                                {fkLine && (
                                  <div
                                    style={{
                                      fontSize: 11,
                                      color: 'var(--accent, #0f7f8d)',
                                      fontFamily: 'var(--font-mono)',
                                    }}
                                  >
                                    ↪ {fkLine}
                                  </div>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      ) : (
                        <div className="empty-hint">
                          <div className="hint-text">暂无匹配字段</div>
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </Card>
  );
});
