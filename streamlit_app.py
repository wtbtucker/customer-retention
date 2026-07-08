from __future__ import annotations

import os
from pathlib import Path

import altair as alt
import pandas as pd
import streamlit as st

from cohort_core import (
    build_cohort_analysis,
    get_month_columns,
    load_sales_from_local,
    load_sales_from_s3,
    mean_second_purchase_rate_by_month,
)

st.set_page_config(
    page_title="Second Purchase Cohorts",
    layout="wide",
)


@st.cache_data(show_spinner=False)
def run_analysis(
    source: str,
    local_data_dir: str,
    s3_uri: str,
    file_pattern: str,
    aws_profile: str,
    aws_region: str,
):
    if source == "S3":
        raw_sales, files_loaded = load_sales_from_s3(
            s3_uri=s3_uri,
            pattern=file_pattern,
            profile_name=aws_profile or None,
            region_name=aws_region or None,
        )
    else:
        raw_sales, files_loaded = load_sales_from_local(
            data_dir=local_data_dir,
            pattern=file_pattern,
        )

    return build_cohort_analysis(raw_sales, files_loaded)


def dataframe_to_csv(dataframe: pd.DataFrame) -> bytes:
    return dataframe.to_csv(index=False).encode("utf-8")


def display_customers(customers: pd.DataFrame) -> pd.DataFrame:
    view = customers.copy()
    view["cohort_month"] = view["cohort_month"].astype(str)
    view["second_purchase_month"] = view["second_purchase_month"].astype(str).replace("NaT", "")
    return view


def long_month_table(dataframe: pd.DataFrame, value_name: str, max_month_number: int) -> pd.DataFrame:
    month_columns = [f"month_{month}" for month in range(max_month_number + 1)]
    available_columns = [column for column in month_columns if column in dataframe.columns]

    long = dataframe.melt(
        id_vars=["cohort_month", "cohort_size"],
        value_vars=available_columns,
        var_name="month",
        value_name=value_name,
    )
    long["month_number"] = long["month"].str.replace("month_", "", regex=False).astype(int)
    return long


st.title("Second Purchase Cohort Analysis")

with st.sidebar:
    st.header("Data")

    default_s3_uri = os.getenv("S3_SALES_URI", "")
    default_source = "S3" if default_s3_uri else "Local"
    source = st.radio("Source", ["S3", "Local"], index=0 if default_source == "S3" else 1)

    file_pattern = st.text_input("File pattern", value=os.getenv("SALES_FILE_PATTERN", "*_sales.csv"))

    if source == "S3":
        s3_uri = st.text_input("S3 URI", value=default_s3_uri, placeholder="s3://bucket/prefix/")
        aws_profile = st.text_input("AWS profile", value=os.getenv("AWS_PROFILE", ""))
        aws_region = st.text_input("AWS region", value=os.getenv("AWS_REGION", ""))
        local_data_dir = "data"
    else:
        local_data_dir = st.text_input("Local data folder", value=os.getenv("LOCAL_SALES_DATA_DIR", "data"))
        s3_uri = ""
        aws_profile = ""
        aws_region = ""

    if st.button("Refresh data"):
        st.cache_data.clear()

if source == "S3" and not s3_uri:
    st.info("Enter an S3 URI like `s3://bucket/prefix/` in the sidebar.")
    st.stop()

try:
    with st.spinner("Loading sales data and building cohorts..."):
        result = run_analysis(
            source=source,
            local_data_dir=local_data_dir,
            s3_uri=s3_uri,
            file_pattern=file_pattern,
            aws_profile=aws_profile,
            aws_region=aws_region,
        )
except Exception as exc:
    st.error(str(exc))
    st.stop()

month_columns = get_month_columns(result.cohort_counts)
max_month = max(int(column.split("_")[1]) for column in month_columns)

with st.sidebar:
    st.header("View")
    months_to_show = st.slider(
        "Months since first purchase",
        min_value=0,
        max_value=max_month,
        value=min(12, max_month),
    )
    cohorts_in_line_chart = st.slider(
        "Recent cohorts in line chart",
        min_value=1,
        max_value=max(1, min(24, len(result.cohort_counts))),
        value=min(12, max(1, min(24, len(result.cohort_counts)))),
    )

total_customers = len(result.customers)
customers_with_second_purchase = int(result.customers["second_purchase_date"].notna().sum())
overall_second_purchase_rate = customers_with_second_purchase / total_customers * 100 if total_customers else 0

st.caption("Source data is RICS Purchase Details report from 1/1/2020 to present")

metric_cols = st.columns(6)
metric_cols[0].metric("Files", f"{len(result.files_loaded):,}")
metric_cols[1].metric("Line items", f"{len(result.raw_sales):,}")
metric_cols[2].metric("Excluded lines", f"{result.excluded_line_items:,}")
metric_cols[3].metric("Transactions", f"{len(result.transactions):,}")
metric_cols[4].metric("Customers", f"{total_customers:,}")
metric_cols[5].metric("Second purchase", f"{overall_second_purchase_rate:.1f}%")

st.caption("Cohorts are based on each customer's first positive-net-sales transaction. Month values show when that customer's second purchase occurred.")

cumulative = result.cohort_counts.copy()
cumulative[month_columns] = cumulative[month_columns].cumsum(axis=1)
cumulative[month_columns] = cumulative[month_columns].div(cumulative["cohort_size"], axis=0).mul(100).round(2)
recent_cumulative = cumulative.tail(cohorts_in_line_chart)
cumulative_long = long_month_table(recent_cumulative, "cumulative_second_purchase_rate", months_to_show)

line_chart = (
    alt.Chart(cumulative_long)
    .mark_line(point=True)
    .encode(
        x=alt.X("month_number:Q", title="Months Since First Purchase"),
        y=alt.Y("cumulative_second_purchase_rate:Q", title="Cumulative Rate (%)"),
        color=alt.Color("cohort_month:N", title="Cohort").scale(scheme="redblue"),
        tooltip=[
            alt.Tooltip("cohort_month:N", title="Cohort"),
            alt.Tooltip("month_number:Q", title="Month"),
            alt.Tooltip("cumulative_second_purchase_rate:Q", title="Cumulative Rate", format=".2f"),
        ],
    )
    .properties(height=360)
)

mean_rates = mean_second_purchase_rate_by_month(result.cohort_percentages, matured_only=True)
mean_rates = mean_rates[mean_rates["month_number"] <= months_to_show]
mean_chart = (
    alt.Chart(mean_rates)
    .mark_bar()
    .encode(
        x=alt.X("month_number:O", title="Months Since First Purchase"),
        y=alt.Y("mean_second_purchase_rate:Q", title="Mean Rate (%)"),
        tooltip=[
            alt.Tooltip("month:N", title="Month"),
            alt.Tooltip("mean_second_purchase_rate:Q", title="Mean Rate", format=".2f"),
            alt.Tooltip("cohorts_included:Q", title="Cohorts Included", format=",")
        ],
        color=alt.Color("mean_second_purchase_rate:Q", scale=alt.Scale(scheme="redblue"))
    )
    .properties(height=360)
)

left, right = st.columns(2)
with left:
    st.subheader("Cumulative Rate")
    st.altair_chart(line_chart, width="stretch")
with right:
    st.subheader("Average Monthly Rate")
    st.altair_chart(mean_chart, width="stretch")

tab_rates, tab_counts, tab_mean, tab_customers, tab_files = st.tabs(
    ["Cohort Rates", "Cohort Counts", "Mean Rates", "Customers", "Files"]
)

with tab_rates:
    st.dataframe(result.cohort_percentages, width="stretch", hide_index=True)
    st.download_button(
        "Download cohort rates",
        dataframe_to_csv(result.cohort_percentages),
        file_name="second_purchase_cohort_percentages.csv",
        mime="text/csv",
    )

with tab_counts:
    st.dataframe(result.cohort_counts, width="stretch", hide_index=True)
    st.download_button(
        "Download cohort counts",
        dataframe_to_csv(result.cohort_counts),
        file_name="second_purchase_cohort_counts.csv",
        mime="text/csv",
    )

with tab_mean:
    st.dataframe(mean_rates, width="stretch", hide_index=True)
    st.download_button(
        "Download mean rates",
        dataframe_to_csv(mean_rates),
        file_name="mean_second_purchase_rate_by_month.csv",
        mime="text/csv",
    )

with tab_customers:
    customer_view = display_customers(result.customers)
    st.dataframe(customer_view, width="stretch", hide_index=True)
    st.download_button(
        "Download customer first/second purchases",
        dataframe_to_csv(customer_view),
        file_name="customer_first_second_purchases.csv",
        mime="text/csv",
    )

with tab_files:
    st.dataframe(pd.DataFrame({"file": result.files_loaded}), width="stretch", hide_index=True)
