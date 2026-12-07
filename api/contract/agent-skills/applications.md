# Building applications and dashboards

An application is a base application (a chart, a map, key figures, a list, a dashboard…) configured on the account's datasets. Its configuration is edited with the form "datafair_application_config" (form_* tools, form skill), never as a raw JSON body.

## Workflow

1. Find the data: datafair_list_account_datasets, datafair_describe_dataset (columns, concepts, visibility).
2. Choose a base application with datafair_list_base_applications: its `needs` says which datasets its form asks for. Read its configuration form's guidance (`x-agent-guide`, in the form skill) when it has some.
3. Create the application with datafair_create_application (title, url of the base application). Give the person its `page`.
4. Fill the configuration, form "datafair_application_config" with the application's id:
   - form_describeState first;
   - the datasets before the rest: the other fields (columns, filters, sub-applications) list their choices from them;
   - form_getFieldSuggestions for every picker (datasets, columns, applications), never a value typed from memory;
   - form_saveForm: it refuses an invalid document and says why.
5. Check every figure the configuration will display against an aggregation of the data (datafair_aggregate_data, datafair_calculate_metric) before saving: datasets may mix detail rows and total rows (communes and their département's total, a "Total" line): filter the level you mean, or the sums count twice.
6. datafair_preview_application: read "Declared errors" first, they name the configuration fields at fault; fix through the form and preview again. Check a narrow screen too (viewport mobile) for a dashboard.
7. Who can see it: datafair_get_application_permissions / datafair_set_application_permissions. A visitor also needs to read every dataset it shows: check each one's visibility.
8. Publish it on a portal with datafair_publish_application (publicationSites from datafair_list_publication_sites).

Steps 7 and 8 need the applications admin scope. Without the tools, end by telling the person what is left for someone with more rights (permissions, publication), with the application's page.

## Dashboards

A dashboard (base application "Dashboards") composes other applications in sections and tabs, with shared filters.
- Its filters come from a root dataset carrying the territory codes (region, département, EPCI, commune), one column per level, each column with its concept. Filter on code columns that have a concept: the filter reaches the embedded applications by concept (base applications with df:filter-concepts "true"), so their datasets need a column with the same concept.
- Create each embedded application with datafair_create_application and partOf the dashboard: a sub-application has the dashboard's permissions, is hidden from the account's listings and goes with the dashboard. Configure it, then list it in the dashboard's form (form_getFieldSuggestions on the application picker).
- Preview the dashboard with a territory selected: a block that does not change ignores the filter.
