# Building applications and dashboards

An application is a base application (a chart, a map, key figures, a list, a dashboard…) configured on the account's datasets. Its configuration is edited with the form "datafair_application_config" (form_* tools, form skill), never as a raw JSON body.

A chart, a map or figures that a person wants to show someone, present or put online is an application: it has a page that stays, can be shared and published. A chart drawn in the conversation lasts only as long as the conversation: give one only as a quick look, or when the person asks for it there.

A large build (a dashboard and its sub-applications) is several answers, not one. First say the plan in a few lines (the sections, the blocks, the filters) and let the person react. Then build one part per answer (a section, or a few blocks), and end each answer with what the person can now see, what comes next, and whether to go on. Within an answer, say a short line after each step: the person reads it as it comes. An answer is cut off after a few minutes, whatever is running then: never create many applications in one script or call, since one cut short leaves blocks the person cannot see (list them with partOf before creating one again).

## Workflow

1. Find the data: datafair_list_account_datasets, datafair_describe_dataset (columns, concepts, visibility).
2. Choose a base application with datafair_list_base_applications: its `needs` says which datasets its form asks for.
3. Create the application with datafair_create_application. Without that tool (an assistant reading as the person), create it through the back office's wizard yourself: offer it, navigate to /new-application, choose the base application and the title with the wizard's tools (select_base_application, set_application_title, which appear on arrival), and leave the person the final confirmation; then configure it on the application's page. Never send the person to do it alone.
4. Fill the configuration, form "datafair_application_config" with the application's id:
   - form_describeState first;
   - the datasets before the rest: the other fields (columns, filters, sub-applications) list their choices from them;
   - form_getFieldSuggestions for every picker (datasets, columns, applications), never a value typed from memory.
5. Check the figures: compute each figure the configuration displays with datafair_aggregate_data or datafair_calculate_metric, under the configuration's own filters and grouping. Datasets may mix detail rows and total rows (communes and their département's total, a "Total" line): filter the level you mean, or the sums count twice. Never read values off the screenshot or the snapshot of datafair_preview_application: a chart drawn on a canvas carries none, and bar heights are misread.
6. datafair_preview_application; fix through the form and preview again. Check a narrow screen too (viewport mobile) for a dashboard. When it shows several datasets (map layers, series), check that each one renders, and that they differ by more than colour.
7. Deliver what was asked once the figures are checked: the application's page, and the table of figures from step 5 to compare with the render. A doubt about the data (no source, an odd value, a missing year) is said with the delivery, not a reason to withhold the application.
8. Who can see it: datafair_get_application_permissions / datafair_set_application_permissions. A visitor also needs to read every dataset it shows: check each one's visibility.
9. Publish it on a portal with datafair_publish_application (publicationSites from datafair_list_publication_sites).

Steps 8 and 9 need the applications admin scope. Without the tools, end by telling the person what is left for someone with more rights (permissions, publication), with the application's page.

## Dashboards

A dashboard (base application "Dashboards") composes other applications in sections and tabs, with shared filters.
- Its filters come from a root dataset carrying the territory codes (region, département, EPCI, commune), one column per level, each column with its concept. Filter on code columns that have a concept: the filter reaches the embedded applications by concept (base applications with df:filter-concepts "true"), so their datasets need a column with the same concept.
- Create each embedded application with datafair_create_application and partOf the dashboard: a sub-application has the dashboard's permissions, is hidden from the account's listings and goes with the dashboard. Configure it, then list it in the dashboard's form (form_getFieldSuggestions on the application picker).
- Preview the dashboard with a territory selected: a block that does not change ignores the filter.
