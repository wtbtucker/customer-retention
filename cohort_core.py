from __future__ import annotations

from dataclasses import dataclass
from fnmatch import fnmatch
from io import BytesIO
from pathlib import Path, PurePosixPath
import re
from typing import BinaryIO
from urllib.parse import urlparse

import pandas as pd


DATE_FORMAT = "%m/%d/%Y %I:%M:%S %p"
SALES_USECOLS = [
    "AccountNumber",
    "CustomerName",
    "Email",
    "Date",
    "Store",
    "Ticket",
    "SKU",
    "Qty",
    "Price",
    "NetSales",
]
READ_DTYPES = {
    "AccountNumber": "string",
    "CustomerName": "string",
    "Email": "string",
    "Date": "string",
    "Store": "string",
    "Ticket": "string",
    "SKU": "string",
    "Qty": "string",
    "Price": "string",
    "NetSales": "string",
}
TRANSACTION_KEYS = ["customer_id", "Ticket", "Date", "Store"]


@dataclass(frozen=True)
class CohortResult:
    files_loaded: list[str]
    raw_sales: pd.DataFrame
    cleaned_sales: pd.DataFrame
    transactions: pd.DataFrame
    purchases: pd.DataFrame
    customers: pd.DataFrame
    cohort_counts: pd.DataFrame
    cohort_percentages: pd.DataFrame
    cohort_counts_by_store: pd.DataFrame
    cohort_percentages_by_store: pd.DataFrame
    excluded_line_items: int


def clean_account_number(value: object) -> object:
    """Return a 10-digit customer id, or pd.NA for unusable account numbers."""
    if pd.isna(value):
        return pd.NA

    digits = re.sub(r"\D", "", str(value).strip())

    if len(digits) == 11 and digits.startswith("1"):
        digits = digits[1:]

    invalid_values = {
        "",
        "0",
        "00",
        "0000000000",
        "9999999999",
        "1234567890",
        "0123456789",
    }

    if digits in invalid_values:
        return pd.NA
    if len(digits) != 10:
        return pd.NA
    if len(set(digits)) == 1:
        return pd.NA

    return digits


def read_sales_csv(source: str | Path | BinaryIO, source_name: str) -> pd.DataFrame:
    sales = pd.read_csv(
        source,
        dtype=READ_DTYPES,
        keep_default_na=False,
        low_memory=False,
        usecols=lambda column: column in SALES_USECOLS,
    )
    sales["SourceFile"] = source_name
    return sales


def load_sales_from_local(data_dir: str | Path, pattern: str = "*_sales.csv") -> tuple[pd.DataFrame, list[str]]:
    data_path = Path(data_dir)
    files = sorted(data_path.glob(pattern))

    if not files:
        raise FileNotFoundError(f"No files matching {pattern!r} found in {data_path.resolve()}")

    frames = [read_sales_csv(file, file.name) for file in files]
    return pd.concat(frames, ignore_index=True), [file.name for file in files]


def parse_s3_uri(s3_uri: str) -> tuple[str, str]:
    parsed = urlparse(s3_uri)
    if parsed.scheme != "s3" or not parsed.netloc:
        raise ValueError("S3 URI must look like s3://bucket/prefix/")
    return parsed.netloc, parsed.path.lstrip("/")


def load_sales_from_s3(
    s3_uri: str,
    pattern: str = "*_sales.csv",
    profile_name: str | None = None,
    region_name: str | None = None,
) -> tuple[pd.DataFrame, list[str]]:
    try:
        import boto3
    except ImportError as exc:
        raise ImportError("Install boto3 to load sales files from S3.") from exc

    bucket, prefix = parse_s3_uri(s3_uri)
    session_kwargs = {}
    if profile_name:
        session_kwargs["profile_name"] = profile_name
    if region_name:
        session_kwargs["region_name"] = region_name

    session = boto3.Session(**session_kwargs)
    client = session.client("s3")

    paginator = client.get_paginator("list_objects_v2")
    page_kwargs = {"Bucket": bucket}
    if prefix:
        page_kwargs["Prefix"] = prefix

    keys: list[str] = []
    for page in paginator.paginate(**page_kwargs):
        for item in page.get("Contents", []):
            key = item["Key"]
            if key.endswith("/"):
                continue
            if fnmatch(PurePosixPath(key).name, pattern):
                keys.append(key)

    if not keys:
        raise FileNotFoundError(f"No S3 objects matching {pattern!r} found under s3://{bucket}/{prefix}")

    frames = []
    loaded_files = []
    for key in sorted(keys):
        body = client.get_object(Bucket=bucket, Key=key)["Body"].read()
        source_name = f"s3://{bucket}/{key}"
        frames.append(read_sales_csv(BytesIO(body), source_name))
        loaded_files.append(source_name)

    return pd.concat(frames, ignore_index=True), loaded_files


def currency_to_number(series: pd.Series) -> pd.Series:
    cleaned = (
        series.astype("string")
        .str.strip()
        .str.replace(",", "", regex=False)
        .str.replace("$", "", regex=False)
        .str.replace(r"^\((.*)\)$", r"-\1", regex=True)
    )
    return pd.to_numeric(cleaned, errors="coerce")


def parse_dates(series: pd.Series) -> pd.Series:
    text = series.astype("string").str.strip()
    parsed = pd.to_datetime(text, format=DATE_FORMAT, errors="coerce")

    missing = parsed.isna() & text.ne("")
    if missing.any():
        parsed.loc[missing] = pd.to_datetime(text.loc[missing], errors="coerce")

    return parsed


def standardize_sales(raw_sales: pd.DataFrame) -> tuple[pd.DataFrame, int]:
    sales = raw_sales.copy()

    for column in SALES_USECOLS:
        if column not in sales.columns:
            sales[column] = ""

    for column in ["AccountNumber", "Ticket", "Store", "CustomerName", "Email", "SKU"]:
        sales[column] = sales[column].astype("string").str.strip()

    sales["customer_id"] = sales["AccountNumber"].apply(clean_account_number).astype("string")
    sales["Date"] = parse_dates(sales["Date"])
    sales["Qty"] = pd.to_numeric(sales["Qty"], errors="coerce")
    sales["Price"] = currency_to_number(sales["Price"])
    sales["NetSales"] = currency_to_number(sales["NetSales"])

    valid = sales["customer_id"].notna() & sales["Date"].notna() & sales["NetSales"].notna()
    excluded_line_items = int((~valid).sum())

    return sales.loc[valid].copy(), excluded_line_items


def build_cohort_analysis(raw_sales: pd.DataFrame, files_loaded: list[str] | None = None) -> CohortResult:
    cleaned_sales, excluded_line_items = standardize_sales(raw_sales)

    transactions = (
        cleaned_sales.groupby(TRANSACTION_KEYS, dropna=False)
        .agg(
            transaction_net_sales=("NetSales", "sum"),
            transaction_qty=("Qty", "sum"),
            line_count=("NetSales", "size"),
            customer_name=("CustomerName", "first"),
            email=("Email", "first"),
        )
        .reset_index()
    )

    # Remove returns, exchanges with net sales greater than 0 are retained
    purchases = transactions[transactions["transaction_net_sales"] > 0].copy()
    purchases = purchases.sort_values(
        ["customer_id", "Date", "Ticket", "Store"],
        kind="mergesort",
    ).reset_index(drop=True)
    purchases["purchase_number"] = purchases.groupby("customer_id").cumcount() + 1
    purchases["purchase_month"] = purchases["Date"].dt.to_period("M")

    first_purchases = (
        purchases[purchases["purchase_number"] == 1][["customer_id", "Date", "Store", "purchase_month"]]
        .rename(columns={"Date": "first_purchase_date", "purchase_month": "cohort_month", "Store": "acquisition_store"})
    )

    second_purchases = (
        purchases[purchases["purchase_number"] == 2][["customer_id", "Date", "purchase_month"]]
        .rename(columns={"Date": "second_purchase_date", "purchase_month": "second_purchase_month"})
    )

    customers = first_purchases.merge(second_purchases, on="customer_id", how="left")
    has_second_purchase = customers["second_purchase_month"].notna()
    customers["months_to_second_purchase"] = pd.NA
    customers.loc[has_second_purchase, "months_to_second_purchase"] = (
        (customers.loc[has_second_purchase, "second_purchase_month"].dt.year - customers.loc[has_second_purchase, "cohort_month"].dt.year) * 12
        + (customers.loc[has_second_purchase, "second_purchase_month"].dt.month - customers.loc[has_second_purchase, "cohort_month"].dt.month)
    )
    customers["months_to_second_purchase"] = customers["months_to_second_purchase"].astype("Int64")

    max_month = customers["months_to_second_purchase"].max()
    max_month = 0 if pd.isna(max_month) else int(max_month)

    cohort_counts = build_cohort_count_table(customers, ["cohort_month"], max_month)
    cohort_percentages = build_cohort_percentage_table(cohort_counts)
    cohort_counts_by_store = build_cohort_count_table(customers, ["cohort_month", "acquisition_store"], max_month)
    cohort_percentages_by_store = build_cohort_percentage_table(cohort_counts_by_store)

    return CohortResult(
        files_loaded=files_loaded or [],
        raw_sales=raw_sales,
        cleaned_sales=cleaned_sales,
        transactions=transactions,
        purchases=purchases,
        customers=customers,
        cohort_counts=cohort_counts,
        cohort_percentages=cohort_percentages,
        cohort_counts_by_store=cohort_counts_by_store,
        cohort_percentages_by_store=cohort_percentages_by_store,
        excluded_line_items=excluded_line_items,
    )


def build_cohort_count_table(customers: pd.DataFrame, group_columns: list[str], max_month: int) -> pd.DataFrame:
    cohort_sizes = customers.groupby(group_columns, dropna=False).size().rename("cohort_size")
    second_purchase_counts = (
        customers[customers["months_to_second_purchase"].notna()]
        .groupby(group_columns + ["months_to_second_purchase"], dropna=False)
        .size()
        .unstack(fill_value=0)
    )

    second_purchase_counts = second_purchase_counts.reindex(cohort_sizes.index, fill_value=0)
    second_purchase_counts = second_purchase_counts.reindex(columns=range(max_month + 1), fill_value=0)
    second_purchase_counts.columns = [f"month_{month}" for month in second_purchase_counts.columns]

    cohort_counts = cohort_sizes.to_frame().join(second_purchase_counts)
    cohort_counts = cohort_counts.rename_axis(group_columns).reset_index()
    cohort_counts["cohort_month"] = cohort_counts["cohort_month"].astype(str)

    if "acquisition_store" in cohort_counts.columns:
        cohort_counts["acquisition_store"] = cohort_counts["acquisition_store"].astype(str)

    return cohort_counts


def build_cohort_percentage_table(cohort_counts: pd.DataFrame) -> pd.DataFrame:
    month_columns = get_month_columns(cohort_counts)
    cohort_percentages = cohort_counts.copy()
    cohort_percentages[month_columns] = (
        cohort_percentages[month_columns]
        .div(cohort_percentages["cohort_size"], axis=0)
        .mul(100)
        .round(2)
    )
    return cohort_percentages


def get_month_columns(dataframe: pd.DataFrame) -> list[str]:
    return sorted(
        [column for column in dataframe.columns if column.startswith("month_")],
        key=lambda column: int(column.split("_")[1]),
    )


def mean_second_purchase_rate_by_month(
    cohort_percentages: pd.DataFrame,
    matured_only: bool = True,
) -> pd.DataFrame:
    rates = cohort_percentages.copy()
    rates["cohort_month_date"] = pd.to_datetime(rates["cohort_month"] + "-01")
    latest_cohort_month = rates["cohort_month_date"].max()

    rows = []
    for column in get_month_columns(rates):
        month_number = int(column.split("_")[1])

        if matured_only:
            eligible = rates[rates["cohort_month_date"] <= latest_cohort_month - pd.DateOffset(months=month_number)]
        else:
            eligible = rates

        rows.append(
            {
                "month": column,
                "month_number": month_number,
                "mean_second_purchase_rate": eligible[column].mean(),
                "cohorts_included": len(eligible),
            }
        )

    return pd.DataFrame(rows)
