-- card groups are scoped to their source, so equal group names in two files stay apart
UPDATE cards SET group_key = path || '#' || group_key;
