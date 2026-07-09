from __future__ import annotations

import argparse
from datetime import datetime
import json
from pathlib import Path
import shutil
import sys

PROJECT_ROOT = Path(__file__).resolve().parents[1]
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from cohort_core import (
    build_cohort_analysis,
    get_month_columns,
    load_sales_from_local,
    load_sales_from_s3,
    mean_second_purchase_rate_by_month,
)


def write_json(path: Path, value: object) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value, indent=2), encoding="utf-8")


def frame_records(dataframe):
    return dataframe.to_dict(orient="records")


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Build static JSON files for the cohort dashboard.")
    parser.add_argument("--source", choices=["local", "s3"], default="local")
    parser.add_argument("--local-data-dir", default="data")
    parser.add_argument("--s3-uri", default="")
    parser.add_argument("--file-pattern", default="*_sales.csv")
    parser.add_argument("--aws-profile", default="")
    parser.add_argument("--aws-region", default="")
    parser.add_argument("--output-dir", default="site/data/latest")
    parser.add_argument("--snapshot-root", default="site/data/snapshots")
    parser.add_argument("--skip-snapshot", action="store_true")
    return parser.parse_args()


def main() -> None:
    args = parse_args()

    if args.source == "s3":
        if not args.s3_uri:
            raise SystemExit("--s3-uri is required when --source s3")
        raw_sales, files_loaded = load_sales_from_s3(
            s3_uri=args.s3_uri,
            pattern=args.file_pattern,
            profile_name=args.aws_profile or None,
            region_name=args.aws_region or None,
        )
        source_location = args.s3_uri
    else:
        raw_sales, files_loaded = load_sales_from_local(args.local_data_dir, args.file_pattern)
        source_location = args.local_data_dir

    result = build_cohort_analysis(raw_sales, files_loaded)
    mean_rates = mean_second_purchase_rate_by_month(result.cohort_percentages, matured_only=True)
    mean_rates["mean_second_purchase_rate"] = mean_rates["mean_second_purchase_rate"].round(2)

    month_columns = get_month_columns(result.cohort_counts)
    customers_with_second_purchase = int(result.customers["second_purchase_date"].notna().sum())
    customer_count = int(len(result.customers))
    overall_rate = round(customers_with_second_purchase / customer_count * 100, 2) if customer_count else 0

    metadata = {
        "refreshed_at": datetime.now().astimezone().isoformat(timespec="seconds"),
        "source": args.source,
        "source_location": source_location,
        "file_pattern": args.file_pattern,
        "files_loaded": files_loaded,
        "file_count": len(files_loaded),
        "raw_line_items": int(len(result.raw_sales)),
        "excluded_line_items": int(result.excluded_line_items),
        "transaction_count": int(len(result.transactions)),
        "purchase_transaction_count": int(len(result.purchases)),
        "customer_count": customer_count,
        "customers_with_second_purchase": customers_with_second_purchase,
        "overall_second_purchase_rate": overall_rate,
        "cohort_count": int(len(result.cohort_counts)),
        "store_count": int(result.cohort_counts_by_store["acquisition_store"].nunique()),
        "acquisition_stores": sorted(result.cohort_counts_by_store["acquisition_store"].dropna().unique().tolist()),
        "cohort_month_min": result.cohort_counts["cohort_month"].min(),
        "cohort_month_max": result.cohort_counts["cohort_month"].max(),
        "max_observed_month": int(month_columns[-1].replace("month_", "")) if month_columns else 0,
    }

    output_dir = Path(args.output_dir)
    output_dir.mkdir(parents=True, exist_ok=True)

    write_json(output_dir / "cohort_counts.json", frame_records(result.cohort_counts))
    write_json(output_dir / "cohort_percentages.json", frame_records(result.cohort_percentages))
    write_json(output_dir / "cohort_counts_by_store.json", frame_records(result.cohort_counts_by_store))
    write_json(output_dir / "cohort_percentages_by_store.json", frame_records(result.cohort_percentages_by_store))
    write_json(output_dir / "mean_second_purchase_rates.json", frame_records(mean_rates))
    write_json(output_dir / "metadata.json", metadata)

    if not args.skip_snapshot:
        snapshot_dir = Path(args.snapshot_root) / datetime.now().strftime("%Y-%m-%d")
        if snapshot_dir.exists():
            shutil.rmtree(snapshot_dir)
        shutil.copytree(output_dir, snapshot_dir)

    print(f"Wrote static dashboard data to {output_dir.resolve()}")


if __name__ == "__main__":
    main()
